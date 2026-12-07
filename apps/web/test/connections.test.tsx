// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CredentialSummary, RuntimeConfigSummary } from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  rotateCredential: vi.fn(),
  createCredential: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, rotateCredential: api.rotateCredential, createCredential: api.createCredential }
  };
});

const { ConnectionsPage } = await import('../src/features/connections/ConnectionsPage.js');

async function chooseStudioOption(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  optionLabel: string
): Promise<void> {
  await user.click(trigger);
  const escaped = optionLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await user.click(
    await screen.findByRole('option', { name: new RegExp(`^${escaped}`) })
  );
}

const credential: CredentialSummary = {
  credentialId: '44444444-4444-4444-8444-444444444444',
  alias: 'fixture-key',
  source: 'linux_secret_service',
  status: 'active',
  version: 2,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z'
};

const config: RuntimeConfigSummary = {
  runtimeConfigId: '55555555-5555-4555-8555-555555555555',
  name: '引用此凭据的配置',
  description: '',
  revision: 1,
  createdAt: '2026-11-18T00:00:00.000Z',
  updatedAt: '2026-11-18T00:00:00.000Z',
  archived: false,
  credentialIds: [credential.credentialId],
  missing: [],
  runnable: true
};

beforeEach(() => {
  window.history.replaceState({}, '', '/connections?view=credentials');
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

function renderPage(onRetry: () => void = () => undefined) {
  window.history.replaceState({}, '', '/connections?view=credentials');
  return render(
    <ConnectionsPage
      credentials={[credential]}
      configs={[config]}
      loading={false}
      error={null}
      onRetry={onRetry}
      onChanged={() => undefined}
    />
  );
}

describe('connections secret lifecycle', () => {
  it('shows only metadata, real usage, and a quiet native-login explanation', () => {
    renderPage();
    expect(screen.getByText('fixture-key')).toBeVisible();
    expect(screen.getByText('系统钥匙串加密保护')).toBeVisible();
    expect(screen.getByText('1 处引用')).toBeVisible();
    expect(screen.queryByText(credential.credentialId)).not.toBeInTheDocument();
    expect(
      screen.getByText(/本机 CLI 已在终端登录的账号无需在此重复录入/)
    ).toBeVisible();
    expect(screen.queryByText('当前版本不支持选中账号导入')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Native.*导入/ })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(/secret/i)).not.toBeInTheDocument();
  });

  it('shows credential usage and creates an explicit MCP-purpose credential', async () => {
    const user = userEvent.setup();
    const mcpCredential: CredentialSummary = {
      ...credential,
      credentialId: '66666666-6666-4666-8666-666666666666',
      alias: 'mcp-fixture-key',
      usage: 'mcp',
      version: 1
    };
    api.createCredential.mockResolvedValue({
      ...mcpCredential,
      credentialId: '77777777-7777-4777-8777-777777777777',
      alias: 'new-mcp-key'
    });
    render(
      <ConnectionsPage
        credentials={[credential, mcpCredential]}
        configs={[config]}
        loading={false}
        error={null}
        onRetry={() => undefined}
        onChanged={() => undefined}
      />
    );
    expect(screen.getByText('通用密钥')).toBeVisible();
    expect(screen.getByText('MCP 专属密钥')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建密钥' }));
    await user.type(screen.getByLabelText(/^密钥别名/), 'new-mcp-key');
    await user.type(screen.getByLabelText(/^Secret/), 'synthetic-mcp-secret');
    await chooseStudioOption(user, screen.getByLabelText('凭据用途'), 'MCP');
    await user.click(screen.getByRole('button', { name: '保存密钥' }));
    await waitFor(() => expect(api.createCredential).toHaveBeenCalledWith({
      alias: 'new-mcp-key',
      secret: 'synthetic-mcp-secret',
      usage: 'mcp'
    }));
  });

  it('clears the secret after an unknown rotate result and does not retry or guess another reference', async () => {
    const user = userEvent.setup();
    api.rotateCredential.mockRejectedValue(new Error('连接在写入后中断'));
    renderPage();
    await user.click(screen.getByRole('button', { name: '轮换 fixture-key' }));
    const secret = screen.getByLabelText(/^新 Secret/);
    await user.type(secret, 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: '轮换到 V3' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('写入结果未知');
    expect(screen.getByLabelText(/^新 Secret/)).toHaveValue('');
    expect(api.rotateCredential).toHaveBeenCalledTimes(1);
    expect(api.rotateCredential).toHaveBeenCalledWith(credential.credentialId, 2, 'synthetic-secret-value');
    expect(screen.getAllByText(/fixture-key/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(credential.credentialId).length).toBeGreaterThan(0);
  });

  it('surfaces the created credential reference after a known create failure and refuses a duplicate create', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    api.createCredential.mockRejectedValue(
      new ApiError(502, 'credential_write_unknown', '密钥存储写入失败。', {
        credentialId: 'new-credential-id',
        version: 1,
        failureCode: 'secret_store_unavailable'
      })
    );
    renderPage(onRetry);
    await user.click(screen.getByRole('button', { name: '新建密钥' }));
    await user.type(screen.getByLabelText(/^密钥别名/), 'manual-key');
    await user.type(screen.getByLabelText(/^Secret/), 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: '保存密钥' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => alert.textContent?.includes('凭据引用 new-credential-id 已创建'))).toBe(true);
    expect(screen.getByText('已创建引用')).toBeVisible();
    expect(screen.getByText('new-credential-id')).toBeVisible();
    expect(screen.getByLabelText(/^Secret/)).toHaveValue('');
    expect(screen.getByLabelText(/^密钥别名/)).toHaveValue('manual-key');
    expect(onRetry).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '保存密钥' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关闭并去列表核对' })).toBeVisible();
  });

  it('restores focus to the same credential action after a failure refresh rebuilds the table', async () => {
    const user = userEvent.setup();
    function RefreshingPage() {
      const [loading, setLoading] = useState(false);
      return (
        <ConnectionsPage
          credentials={[credential]}
          configs={[config]}
          loading={loading}
          error={null}
          onRetry={() => {
            setLoading(true);
            window.setTimeout(() => setLoading(false), 0);
          }}
          onChanged={() => undefined}
        />
      );
    }
    api.rotateCredential.mockRejectedValue(
      new ApiError(502, 'credential_write_unknown', '密钥存储写入失败。', {
        credentialId: credential.credentialId,
        version: 3
      })
    );
    render(<RefreshingPage />);
    await user.click(screen.getByRole('button', { name: '轮换 fixture-key' }));
    await user.type(screen.getByLabelText(/^新 Secret/), 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: /轮换到 V/ }));
    await screen.findByRole('alert');
    const rebuilt = await screen.findByRole('button', { name: '轮换 fixture-key' });
    await waitFor(() => expect(rebuilt).toBeVisible());
    await user.click(screen.getByRole('button', { name: '关闭并去列表核对' }));
    await waitFor(() => expect(document.activeElement).toBe(rebuilt));
  });

  it('focuses the page heading when the original action disappears after a failed refresh', async () => {
    const user = userEvent.setup();
    function RemovedPage() {
      const [credentials, setCredentials] = useState([credential]);
      const [loading, setLoading] = useState(false);
      return (
        <ConnectionsPage
          credentials={credentials}
          configs={[config]}
          loading={loading}
          error={null}
          onRetry={() => {
            setLoading(true);
            window.setTimeout(() => {
              setCredentials([]);
              setLoading(false);
            }, 0);
          }}
          onChanged={() => undefined}
        />
      );
    }
    api.rotateCredential.mockRejectedValue(
      new ApiError(502, 'credential_write_unknown', '密钥存储写入失败。', {
        credentialId: credential.credentialId,
        version: 3
      })
    );
    render(<RemovedPage />);
    await user.click(screen.getByRole('button', { name: '轮换 fixture-key' }));
    await user.type(screen.getByLabelText(/^新 Secret/), 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: /轮换到 V/ }));
    await screen.findByText('还没有密钥');
    await user.click(screen.getByRole('button', { name: '关闭并去列表核对' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: '连接与凭据' }));
    });
    expect(screen.getByRole('heading', { name: '连接与凭据' })).toHaveAttribute('tabindex', '-1');
  });

  it('keeps a known rotate failure on the original reference and clears the secret', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    api.rotateCredential.mockRejectedValue(
      new ApiError(502, 'credential_write_unknown', '密钥存储写入失败。', {
        credentialId: credential.credentialId,
        version: 3,
        failureCode: 'secret_store_unavailable'
      })
    );
    renderPage(onRetry);
    await user.click(screen.getByRole('button', { name: '轮换 fixture-key' }));
    await user.type(screen.getByLabelText(/^新 Secret/), 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: /轮换到 V/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('原引用');
    expect(screen.getByLabelText(/^新 Secret/)).toHaveValue('');
    expect(onRetry).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /轮换到 V/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关闭并去列表核对' })).toBeVisible();
  });

  it('keeps the alias but clears the secret after a failed create', async () => {
    const user = userEvent.setup();
    api.createCredential.mockRejectedValue(new Error('密钥存储不可用'));
    renderPage();
    await user.click(screen.getByRole('button', { name: '新建密钥' }));
    await user.type(screen.getByLabelText(/^密钥别名/), 'manual-key');
    await user.type(screen.getByLabelText(/^Secret/), 'synthetic-secret-value');
    await user.click(screen.getByRole('button', { name: '保存密钥' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((alert) => alert.textContent?.includes('Secret 已清空'))).toBe(true);
    expect(screen.getByLabelText(/^密钥别名/)).toHaveValue('manual-key');
    expect(screen.getByLabelText(/^Secret/)).toHaveValue('');
  });
});

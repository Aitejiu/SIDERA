// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  CredentialSummary,
  McpDefinitionRead,
  ResourceSummary,
  RoleSummary
} from '../src/features/chat/types.js';
import { ApiError } from '../src/shared/api/client.js';

const api = vi.hoisted(() => ({
  getMcpDefinition: vi.fn(),
  saveMcpDefinition: vi.fn(),
  createResource: vi.fn(),
  getResource: vi.fn()
}));

vi.mock('../src/shared/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/client.js')>();
  return {
    ...actual,
    chatApi: { ...actual.chatApi, ...api }
  };
});

const { McpDefinitionEditor } = await import('../src/features/roles/resources/McpDefinitionEditor.js');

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

const now = '2026-11-18T00:00:00.000Z';
const roleId = '11111111-1111-4111-8111-111111111111';
const mcpId = '22222222-2222-4222-8222-222222222222';
const credentialMpcId = '33333333-3333-4333-8333-333333333333';
const credentialModelId = '44444444-4444-4444-8444-444444444444';
const credentialRevokedId = '55555555-5555-4555-8555-555555555555';

const role: RoleSummary = {
  roleId,
  name: 'MCP 角色',
  description: '',
  instructions: '',
  revision: 1,
  createdAt: now,
  updatedAt: now,
  archived: false,
  resources: [],
  missing: [],
  runnable: true
};

const mcp = (overrides: Partial<ResourceSummary> = {}): ResourceSummary => ({
  resourceId: mcpId,
  kind: 'mcp',
  name: 'Fixture MCP',
  description: '合成 MCP 定义',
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
    digest: 'sha256:definition',
    credentialIds: []
  },
  missing: [],
  runnable: true,
  ...overrides
});

const definition: McpDefinitionRead = {
  definition: {
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    enabled: true,
    command: ['node', 'server.mjs', '--stdio'],
    environment: {
      MCP_LITERAL: { kind: 'literal', value: 'plain-value' }
    }
  },
  digest: 'sha256:definition',
  credentialIds: []
};

const credentials: CredentialSummary[] = [
  {
    credentialId: credentialMpcId,
    alias: 'mcp-key',
    usage: 'mcp',
    source: 'linux_secret_service',
    status: 'active',
    version: 1,
    createdAt: now,
    updatedAt: now
  },
  {
    credentialId: credentialRevokedId,
    alias: 'mcp-revoked',
    usage: 'mcp',
    source: 'linux_secret_service',
    status: 'revoked',
    version: 2,
    createdAt: now,
    updatedAt: now
  },
  {
    credentialId: credentialModelId,
    alias: 'model-key',
    usage: 'model-provider',
    source: 'linux_secret_service',
    status: 'active',
    version: 1,
    createdAt: now,
    updatedAt: now
  }
];

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  api.getMcpDefinition.mockReset();
  api.saveMcpDefinition.mockReset();
  api.createResource.mockReset();
  api.getResource.mockReset();
  api.getMcpDefinition.mockResolvedValue(definition);
  api.saveMcpDefinition.mockResolvedValue(mcp({ revision: 4 }));
  api.getResource.mockResolvedValue(mcp({ revision: 4 }));
});

function renderEditor(resource: ResourceSummary | null = mcp()) {
  const onSaved = vi.fn();
  render(
    <McpDefinitionEditor
      role={role}
      {...(resource === null ? {} : { resource })}
      credentials={credentials}
      onClose={() => undefined}
      onSaved={onSaved}
    />
  );
  return onSaved;
}

describe('MCP definition editor', () => {
  it('loads a definition only for the explicit edit and saves exact stdio/secret fields', async () => {
    const user = userEvent.setup();
    const onSaved = renderEditor();
    await screen.findByDisplayValue('node');
    expect(api.getMcpDefinition).toHaveBeenCalledWith(mcpId, 3, undefined);
    const command = screen.getByLabelText('命令参数 1');
    await user.clear(command);
    await user.type(command, 'node-updated');
    await user.click(screen.getByRole('button', { name: '添加' }));
    const name = screen.getByLabelText('环境变量名称 2');
    await user.type(name, 'MCP_SECRET');
    await chooseStudioOption(user, screen.getByLabelText('环境变量类型 2'), 'MCP 凭据');
    await user.click(screen.getByLabelText('环境变量凭据 2'));
    const credentialList = await screen.findByRole('listbox', {
      name: '环境变量凭据 2'
    });
    expect(credentialList).toHaveTextContent('mcp-key');
    expect(credentialList).not.toHaveTextContent('mcp-revoked');
    expect(credentialList).not.toHaveTextContent('model-key');
    await user.click(screen.getByRole('option', { name: /^mcp-key/ }));
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1));
    const [id, revision, input] = api.saveMcpDefinition.mock.calls[0]!;
    expect(id).toBe(mcpId);
    expect(revision).toBe(3);
    expect(input).toEqual({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['node-updated', 'server.mjs', '--stdio'],
        environment: {
          MCP_LITERAL: { kind: 'literal', value: 'plain-value' },
          MCP_SECRET: { kind: 'secret', credentialId: credentialMpcId }
        }
      }
    });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ revision: 4 }));
  });

  it('uses the server role ownership for a role-owned definition save', async () => {
    const user = userEvent.setup();
    renderEditor(mcp({ ownership: { kind: 'role', roleId } }));
    await screen.findByDisplayValue('node');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1));
    expect(api.saveMcpDefinition.mock.calls[0]?.[2]).toMatchObject({ roleId });
  });

  it('saves an HTTP definition and never sends timeout/OAuth/tool fields', async () => {
    const user = userEvent.setup();
    api.getMcpDefinition.mockResolvedValue({
      definition: {
        format: 'workbench-mcp-v1',
        transport: 'http',
        enabled: false,
        url: 'http://127.0.0.1:9876/mcp',
        headers: { Authorization: { kind: 'secret', credentialId: credentialMpcId } }
      },
      digest: 'sha256:http',
      credentialIds: [credentialMpcId]
    });
    api.saveMcpDefinition.mockResolvedValue(mcp({ revision: 4 }));
    renderEditor();
    const url = await screen.findByDisplayValue('http://127.0.0.1:9876/mcp');
    await user.clear(url);
    await user.type(url, 'http://127.0.0.1:9876/mcp');
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1));
    expect(api.saveMcpDefinition.mock.calls[0]?.[2].definition).toEqual({
      format: 'workbench-mcp-v1',
      transport: 'http',
      enabled: false,
      url: 'http://127.0.0.1:9876/mcp',
      headers: { Authorization: { kind: 'secret', credentialId: credentialMpcId } }
    });
  });

  it('keeps the created id and draft when the package PUT fails and retries without creating again', async () => {
    const user = userEvent.setup();
    const created = mcp({ revision: 1, package: undefined, missing: ['body'], runnable: false });
    api.createResource.mockResolvedValue(created);
    api.saveMcpDefinition.mockRejectedValueOnce(
      new ApiError(503, 'resource_store_unavailable', '资源存储不可用。')
    );
    api.saveMcpDefinition.mockResolvedValueOnce(mcp({ revision: 2, package: created.package }));
    renderEditor(null);
    await user.type(screen.getByLabelText('显示名称'), '新建 MCP');
    await user.type(screen.getByLabelText('命令参数 1'), 'node');
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await screen.findByRole('alert');
    expect(api.createResource).toHaveBeenCalledTimes(1);
    expect(api.saveMcpDefinition).toHaveBeenCalledTimes(1);
    expect(api.saveMcpDefinition.mock.calls[0]?.[0]).toBe(created.resourceId);
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(2));
    expect(api.createResource).toHaveBeenCalledTimes(1);
    expect(api.saveMcpDefinition.mock.calls[1]?.[0]).toBe(created.resourceId);
    expect(api.saveMcpDefinition.mock.calls[1]?.[1]).toBe(1);
  });

  it('keeps the form on a 409 and re-reads only after an explicit revision check', async () => {
    const user = userEvent.setup();
    api.saveMcpDefinition.mockRejectedValueOnce(
      new ApiError(409, 'revision_conflict', '定义修订冲突', { currentRevision: 4 })
    );
    api.saveMcpDefinition.mockResolvedValueOnce(mcp({ revision: 5 }));
    renderEditor();
    const command = await screen.findByDisplayValue('node');
    await user.clear(command);
    await user.type(command, 'node-edit');
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    expect(await screen.findByText('定义修订冲突')).toBeVisible();
    expect(screen.getByDisplayValue('node-edit')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '核对最新修订' }));
    expect(await screen.findByText('已核对最新修订 4；当前定义草稿保留。')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '保存定义' }));
    await waitFor(() => expect(api.saveMcpDefinition).toHaveBeenCalledTimes(2));
    expect(api.saveMcpDefinition.mock.calls[1]?.[1]).toBe(4);
  });
});

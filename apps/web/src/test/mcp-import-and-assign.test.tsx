// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ContextHost } from '../shared/ContextMenu';
import { ctx } from '../shared/core';
import { Connections } from '../panels/connections/ConnectionsPanel';

let container: HTMLDivElement;
let root: Root;

const baseRoles = [
  {
    roleId: 'role-1',
    name: '架构师',
    description: 'desc',
    instructions: 'inst',
    runtimeConfigId: 'cfg-1',
    revision: 3,
    archived: false,
    resources: [
      { resourceId: 'skill-1', revision: 1 },
      { resourceId: 'mcp-1', revision: 2 }
    ]
  },
  {
    roleId: 'role-2',
    name: '工程师',
    description: 'desc-2',
    instructions: 'inst-2',
    runtimeConfigId: 'cfg-1',
    revision: 5,
    archived: false,
    resources: [
      { resourceId: 'skill-2', revision: 1 },
      { resourceId: 'mcp-other', revision: 1 }
    ]
  }
];

const baseRes = [
  {
    resourceId: 'mcp-1',
    kind: 'mcp',
    name: 'github',
    description: '从 codex 导入',
    revision: 2,
    archived: false,
    package: { transport: 'stdio' }
  },
  {
    resourceId: 'mcp-other',
    kind: 'mcp',
    name: 'fetch',
    description: '',
    revision: 1,
    archived: false,
    package: { transport: 'http' }
  }
];

function Harness({
  roles = baseRoles,
  res = baseRes,
  refresh = vi.fn().mockResolvedValue(undefined)
}: any) {
  const [popup, pop] = useState<any>(null);
  return (
    <ctx.Provider
      value={{
        keys: [],
        mem: [],
        roles,
        res,
        configs: [{ runtimeConfigId: 'cfg-1', runtimeId: 'rt-1', model: { modelId: 'gpt-5' } }],
        rt: [{ runtimeId: 'rt-1', kind: 'codex', brand: { name: 'Codex' } }],
        prefs: {},
        mob: () => undefined,
        pop,
        close: () => pop(null),
        refresh
      }}
    >
      <Connections />
      <ContextHost />
      {popup}
    </ctx.Provider>
  );
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function findButton(label: string, scope: ParentNode = document.body): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((btn) =>
    btn.textContent?.includes(label)
  );
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  flushSync(() => root.render(null));
  container.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

it('scans host MCP servers with search, source tags, status tabs, and imports selected keys', async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const discovered = [
    {
      key: 'k-codex',
      name: 'git-mcp',
      source: 'codex',
      transport: 'stdio',
      summary: 'uvx mcp-server-git · env: TOKEN=[REDACTED]',
      status: 'new',
      importable: true,
      hasInlineEnv: true,
      envKeys: ['TOKEN']
    },
    {
      key: 'k-claude',
      name: 'slack-mcp',
      source: 'claude-desktop',
      transport: 'http',
      summary: 'https://[REDACTED]@slack.example.test/mcp?api_key=[REDACTED]',
      status: 'new',
      importable: true,
      hasInlineEnv: true,
      envKeys: []
    },
    {
      key: 'k-cursor',
      name: 'github',
      source: 'cursor',
      transport: 'stdio',
      summary: 'npx -y @modelcontextprotocol/server-github',
      status: 'already_imported',
      importable: true,
      hasInlineEnv: false
    },
    {
      key: 'k-gemini',
      name: 'stitch',
      source: 'gemini',
      transport: 'stdio',
      summary: 'stitch-mcp',
      status: 'new',
      importable: false,
      hasInlineEnv: false
    }
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/mcp/host-discovered' && (!init?.method || init.method === 'GET')) {
      return new Response(JSON.stringify({ data: discovered }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (url === '/api/mcp/import-host' && init?.method === 'POST') {
      return new Response(JSON.stringify({ data: { imported: [], counts: { created: 1, alreadyImported: 0 } } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  flushSync(() => root.render(<Harness refresh={refresh} />));

  const importBtn = findButton('从本机导入 MCP', container);
  expect(importBtn).toBeDefined();
  expect(importBtn!.className).toContain('border');
  expect(findButton('新建 MCP 服务', container)).toBeDefined();
  expect(container.querySelector<HTMLInputElement>('input[placeholder="搜索 MCP 服务"]')).not.toBeNull();
  flushSync(() => importBtn!.click());
  await settle();

  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog).not.toBeNull();
  const tags = Array.from(dialog!.querySelectorAll('.mcpSourceTag')).map((el) => el.textContent);
  expect(tags).toEqual(['Codex', 'Claude', 'Cursor', 'Gemini']);
  expect(dialog!.querySelectorAll('.mcpImportMeta')).toHaveLength(4);
  expect(dialog!.querySelectorAll('.mcpStatusImported')).toHaveLength(1);
  expect(dialog!.querySelectorAll('.mcpStatusDisabled')).toHaveLength(1);
  const hints = Array.from(dialog!.querySelectorAll('.mcpEnvHint')).map((el) => el.textContent);
  expect(hints).toEqual([
    '含内联凭据 · 导入时已剥离秘密值并保留键名',
    '含内联凭据 · 导入时已自动剥离秘密值'
  ]);

  // Filter to 已导入
  const importedTab = findButton('已导入', dialog!);
  flushSync(() => importedTab!.click());
  expect(dialog!.querySelectorAll('.mcpImportRow')).toHaveLength(1);
  expect(dialog!.textContent).toContain('github');
  const alreadyCheckbox = dialog!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(alreadyCheckbox.disabled).toBe(true);

  // Filter to 新发现 and search Claude
  flushSync(() => findButton('新发现', dialog!)!.click());
  expect(dialog!.querySelectorAll('.mcpImportRow')).toHaveLength(3);
  const search = dialog!.querySelector<HTMLInputElement>('input[placeholder*="搜索"]')!;
  flushSync(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(search, 'Claude');
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(dialog!.querySelectorAll('.mcpImportRow')).toHaveLength(1);
  expect(dialog!.textContent).toContain('slack-mcp');

  // Check slack-mcp and submit 导入所选
  const checkbox = dialog!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  flushSync(() => checkbox.click());
  const submit = findButton('导入所选', dialog!)!;
  expect(submit.disabled).toBe(false);
  flushSync(() => submit.click());
  await settle();

  const postCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/mcp/import-host');
  expect(postCall).toBeDefined();
  expect(JSON.parse(String(postCall![1]?.body))).toEqual({ keys: ['k-claude'] });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it('displays mounted agent count, assigns MCP via action button preserving existing resources, and supports context menu', async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const patches: Array<{ url: string; body: any }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH' && url.startsWith('/api/roles/')) {
        patches.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    })
  );

  flushSync(() => root.render(<Harness refresh={refresh} />));

  const rows = Array.from(container.querySelectorAll<HTMLElement>('.row'));
  const githubRow = rows.find((row) => row.textContent?.includes('github'))!;
  expect(githubRow.textContent).toContain('1 个智能体已挂载');

  // Open assign modal via action button
  const assignBtn = findButton('分配给智能体', githubRow)!;
  expect(assignBtn).toBeDefined();
  flushSync(() => assignBtn.click());

  const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
  const checkboxes = Array.from(dialog.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes[0]!.checked).toBe(true); // role-1 already mounted
  expect(checkboxes[1]!.checked).toBe(false); // role-2 not mounted

  // Toggle both: unassign role-1, assign role-2
  flushSync(() => checkboxes[0]!.click());
  flushSync(() => checkboxes[1]!.click());
  flushSync(() => findButton('保存分配', dialog)!.click());
  await settle();

  expect(patches).toEqual([
    expect.objectContaining({
      url: '/api/roles/role-1',
      body: expect.objectContaining({
        expectedRevision: 3,
        resources: [{ resourceId: 'skill-1', revision: 1 }]
      })
    }),
    expect.objectContaining({
      url: '/api/roles/role-2',
      body: expect.objectContaining({
        expectedRevision: 5,
        resources: [
          { resourceId: 'skill-2', revision: 1 },
          { resourceId: 'mcp-other', revision: 1 },
          { resourceId: 'mcp-1', revision: 2 }
        ]
      })
    })
  ]);
  expect(refresh).toHaveBeenCalledTimes(1);

  // Right-click context menu also exposes 分配给智能体
  flushSync(() => {
    githubRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }));
  });
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
  expect(menu).not.toBeNull();
  expect(menu.textContent).toContain('归档 MCP 服务');
  const menuAssign = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (btn) => btn.textContent?.includes('分配给智能体')
  )!;
  expect(menuAssign).toBeDefined();
  flushSync(() => menuAssign.click());
  expect(document.body.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(
    '分配给智能体'
  );
});

it('sets horizontal flex layout and mobile overflow guards for choiceRow and mcpImportRow in studio.css', () => {
  const css = readFileSync(join(import.meta.dirname, '..', 'shared', 'studio.css'), 'utf8');
  expect(css).toMatch(/\.choiceList\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  expect(css).toMatch(/\.choiceList label\.choiceRow\s*\{[^}]*flex-direction:\s*row/);
  expect(css).toMatch(/\.choiceList label\.choiceRow\s*\{[^}]*align-items:\s*flex-start/);
  expect(css).toMatch(/\.choiceList label\.choiceRow:has\(:disabled\)\s*\{[^}]*cursor:\s*not-allowed/);
  expect(css).toMatch(/\.choiceList \.mcpImportRow>\.grow\s*\{[^}]*min-width:\s*0/);
  expect(css).toMatch(/@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*\.choiceList label\.mcpImportRow\s*\{[^}]*flex-wrap:\s*wrap/);
  expect(css).toMatch(/@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*\.choiceList \.mcpImportMeta\s*\{[^}]*width:\s*100%/);
  expect(css).toMatch(/@media\s*\(max-width:\s*600px\)\s*\{[\s\S]*\.studio \.connectionRow>\.grow\s*\{[^}]*flex:\s*1 1 calc\(100%/);
});

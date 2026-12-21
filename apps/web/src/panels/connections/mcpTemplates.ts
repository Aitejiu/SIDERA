import type {
  DiscoveredHostMcp,
  McpQuickTemplate,
  McpServerRecord,
  McpValue
} from '../../shared/types';

export interface KeyValueRow {
  readonly id: string;
  readonly key: string;
  readonly mode: 'literal' | 'secret';
  readonly value: string;
  readonly secretKey: string;
}

export interface McpDraft {
  readonly name: string;
  readonly description: string;
  readonly transport: 'stdio' | 'http';
  readonly command: string;
  readonly argsText: string;
  readonly envRows: readonly KeyValueRow[];
  readonly url: string;
  readonly headerRows: readonly KeyValueRow[];
  readonly workdir: string;
}

let rowCounter = 0;

export function makeRow(
  key = '',
  mode: 'literal' | 'secret' = 'literal',
  value = '',
  secretKey = ''
): KeyValueRow {
  rowCounter += 1;
  return { id: `kv-${rowCounter}`, key, mode, value, secretKey };
}

export const FALLBACK_MCP_TEMPLATES: readonly McpQuickTemplate[] = [
  {
    id: 'filesystem',
    name: 'filesystem',
    title: '本地文件系统',
    label: '本地文件系统',
    description: '通过官方 Filesystem MCP 服务读写指定工作目录内的文件。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/workspace'],
    suggestedName: 'filesystem',
    icon: 'folder',
    category: '本地工具'
  },
  {
    id: 'git',
    name: 'git',
    title: 'Git 仓库',
    label: 'Git 仓库',
    description: '检查提交历史、差异、分支与工作区状态。',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-git', '--repository', '/path/to/repo'],
    suggestedName: 'git',
    icon: 'git-branch',
    category: '本地工具'
  },
  {
    id: 'fetch',
    name: 'fetch',
    title: '网页抓取 Fetch',
    label: '网页抓取 Fetch',
    description: '抓取网页并转换为简洁 Markdown 文本供模型阅读。',
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
    suggestedName: 'fetch',
    icon: 'globe',
    category: '网络工具'
  },
  {
    id: 'remote-http',
    name: 'remote-http',
    title: '远程 Streamable HTTP 服务',
    label: '远程 Streamable HTTP 服务',
    description: '登记一个远程 Streamable HTTP MCP 服务，可按需引用保险箱密钥。',
    transport: 'http',
    url: 'https://example.com/mcp',
    suggestedName: 'remote-http',
    icon: 'server',
    category: '远程服务'
  }
];

export function normalizeTemplates(
  remote: readonly McpQuickTemplate[] | undefined
): readonly McpQuickTemplate[] {
  return Array.isArray(remote) && remote.length > 0 ? remote : FALLBACK_MCP_TEMPLATES;
}

function convertRows(source: Readonly<Record<string, McpValue>> | undefined): KeyValueRow[] {
  return Object.entries(source ?? {}).map(([key, value]) =>
    value.kind === 'secret'
      ? makeRow(key, 'secret', '', value.secretKey)
      : makeRow(key, 'literal', value.value, '')
  );
}

export function draftFromServer(server: McpServerRecord): McpDraft {
  if (server.transport === 'stdio') {
    return {
      name: server.name,
      description: server.description ?? '',
      transport: 'stdio',
      command: server.command,
      argsText: (server.args ?? []).join('\n'),
      envRows: convertRows(server.env),
      url: '',
      headerRows: [],
      workdir: ''
    };
  }
  return {
    name: server.name,
    description: server.description ?? '',
    transport: 'http',
    command: '',
    argsText: '',
    envRows: [],
    url: server.url,
    headerRows: convertRows(server.headers),
    workdir: ''
  };
}

export function emptyDraft(): McpDraft {
  return {
    name: '',
    description: '',
    transport: 'stdio',
    command: '',
    argsText: '',
    envRows: [],
    url: '',
    headerRows: [],
    workdir: ''
  };
}

export function rowsToValues(
  rows: readonly KeyValueRow[]
): Record<string, McpValue> | undefined {
  const result: Record<string, McpValue> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key.length === 0) continue;
    result[key] =
      row.mode === 'secret'
        ? { kind: 'secret', secretKey: row.secretKey.trim() }
        : { kind: 'literal', value: row.value };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function draftToRecord(draft: McpDraft): McpServerRecord {
  const name = draft.name.trim();
  const description = draft.description.trim();
  if (draft.transport === 'stdio') {
    const args = draft.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const env = rowsToValues(draft.envRows);
    return {
      name,
      ...(description.length > 0 ? { description } : {}),
      transport: 'stdio',
      command: draft.command.trim(),
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { env } : {})
    };
  }
  const headers = rowsToValues(draft.headerRows);
  return {
    name,
    ...(description.length > 0 ? { description } : {}),
    transport: 'http',
    url: draft.url.trim(),
    ...(headers ? { headers } : {})
  };
}

export function draftFromDiscovered(entry: DiscoveredHostMcp): McpDraft {
  if (entry.transport === 'stdio') {
    return {
      name: entry.name,
      description: `从 ${entry.sourcePath} 发现`,
      transport: 'stdio',
      command: entry.command ?? '',
      argsText: (entry.args ?? []).join('\n'),
      envRows: (entry.envKeys ?? []).map((key) => makeRow(key, 'literal', '', '')),
      url: '',
      headerRows: [],
      workdir: ''
    };
  }
  return {
    name: entry.name,
    description: `从 ${entry.sourcePath} 发现`,
    transport: 'http',
    command: '',
    argsText: '',
    envRows: [],
    url: entry.url ?? '',
    headerRows: (entry.headerNames ?? []).map((name) => makeRow(name, 'literal', '', '')),
    workdir: ''
  };
}

export function templateToDraft(template: McpQuickTemplate): McpDraft {
  return {
    name: template.suggestedName ?? template.name ?? template.id,
    description: template.description,
    transport: template.transport,
    command: template.command ?? '',
    argsText: (template.args ?? []).join('\n'),
    envRows: convertRows(template.env),
    url: template.url ?? '',
    headerRows: convertRows(template.headers),
    workdir: ''
  };
}

export function applyWorkdirToArgs(argsText: string, workdir: string): string {
  if (workdir.trim().length === 0) return argsText;
  return argsText.replace(/\/path\/to\/[A-Za-z0-9_.-]+/g, workdir.trim());
}

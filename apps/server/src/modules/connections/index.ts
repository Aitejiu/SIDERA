import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  AgentRevisionConflictError,
  type AgentProfile,
  type AgentProfileRegistry,
  type McpRegistry,
  type McpServerRecord,
  type SecretStorePort
} from '@sidera/agent';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import { asRecord, badRequest, conflict, forbidden, notFound, optionalRecord } from '../../shared/http-errors.js';
import { isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
import {
  createMemoryStore,
  isMemoryScope,
  type MemoryEntry,
  type MemoryScope,
  type MemoryStore
} from '../../shared/memory-store.js';
import type { McpValue } from '@sidera/agent';

export interface ConnectionsModuleOptions {
  readonly mcps: McpRegistry;
  readonly secretStore: SecretStorePort;
  readonly profiles?: AgentProfileRegistry;
  readonly dataDir?: string;
  readonly memoryStore?: MemoryStore;
  readonly hostHomeDir?: string;
  readonly uiEvents?: UiEventBus;
}

export interface ConnectionsModule {
  readonly name: 'connections';
  register(app: FastifyInstance): void;
}

export interface McpQuickTemplate {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly label: string;
  readonly description: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, McpValue>>;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
  readonly suggestedName: string;
  readonly icon: string;
  readonly category: string;
}

export const MCP_TEMPLATES: readonly McpQuickTemplate[] = [
  {
    id: 'filesystem',
    name: 'filesystem',
    title: '本地文件系统',
    label: '本地文件系统',
    description: '通过官方 Filesystem MCP 服务读写指定工作目录内的文件。',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/path/to/workspace'],
    env: {},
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
    env: {},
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
    env: {},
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
    headers: {},
    suggestedName: 'remote-http',
    icon: 'server',
    category: '远程服务'
  }
];

function queryValues(value: unknown): readonly string[] {
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  if (Array.isArray(value)) {
    const result: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        result.push(
          ...item
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part.length > 0)
        );
      }
    }
    return result;
  }
  return [];
}

function normalizeProfileIds(value: unknown): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw badRequest('assignToProfileIds must be an array of profile IDs');
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw badRequest('assignToProfileIds entries must be non-empty strings');
    }
    const id = entry.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalizeTags(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('tags must be an array of strings');
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw badRequest('tags entries must be strings');
    const trimmed = entry.trim();
    if (trimmed.length > 0 && !result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

function normalizeScopeTarget(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw badRequest('scopeTarget must be a string or null');
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function createInMemoryMemoryStore(): MemoryStore {
  const memories = new Map<string, MemoryEntry>();
  let counter = 0;
  const clone = (entry: MemoryEntry): MemoryEntry => ({ ...entry, tags: [...entry.tags] });
  const sorted = (entries: MemoryEntry[]): readonly MemoryEntry[] =>
    entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    list(filter = {}) {
      const q = filter.q?.trim().toLowerCase() ?? '';
      return sorted(
        [...memories.values()]
          .filter((entry) => (filter.scope ? entry.scope === filter.scope : true))
          .filter((entry) => {
            if (!q) return true;
            return (
              entry.title.toLowerCase().includes(q) ||
              entry.content.toLowerCase().includes(q) ||
              entry.tags.some((tag) => tag.toLowerCase().includes(q)) ||
              (entry.scopeTarget ?? '').toLowerCase().includes(q)
            );
          })
          .map(clone)
      );
    },
    get(id: string) {
      const entry = memories.get(id);
      return entry ? clone(entry) : null;
    },
    create(input) {
      counter += 1;
      const now = new Date().toISOString();
      const entry: MemoryEntry = {
        id: `mem-${counter}`,
        title: input.title,
        content: input.content,
        scope: input.scope,
        scopeTarget:
          typeof input.scopeTarget === 'string' && input.scopeTarget.trim().length > 0
            ? input.scopeTarget.trim()
            : null,
        tags: [...(input.tags ?? [])],
        createdAt: now,
        updatedAt: now
      };
      memories.set(entry.id, entry);
      return clone(entry);
    },
    update(id, patch) {
      const existing = memories.get(id);
      if (!existing) return null;
      const next: MemoryEntry = {
        ...existing,
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.content !== undefined ? { content: patch.content } : {}),
        ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
        ...(patch.scopeTarget !== undefined
          ? {
              scopeTarget:
                typeof patch.scopeTarget === 'string' && patch.scopeTarget.trim().length > 0
                  ? patch.scopeTarget.trim()
                  : null
            }
          : {}),
        ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
        updatedAt: new Date().toISOString()
      };
      memories.set(id, next);
      return clone(next);
    },
    remove(id: string) {
      return memories.delete(id);
    },
    filePath() {
      return ':memory:';
    }
  };
}

interface CredentialMeta {
  readonly credentialId: string;
  readonly alias: string;
  readonly usage: 'model-provider' | 'mcp';
  readonly providerId: string;
  readonly status: 'active' | 'revoked';
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MemoryConnectionRecord {
  readonly connectionId: string;
  readonly name: string;
  readonly description: string;
  readonly archived: boolean;
  readonly revision: number;
}

function normalizeCredentialMeta(raw: unknown): CredentialMeta | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.credentialId !== 'string' ||
    record.credentialId.trim().length === 0 ||
    typeof record.alias !== 'string' ||
    record.alias.trim().length === 0
  ) {
    return null;
  }
  const now = new Date().toISOString();
  return {
    credentialId: record.credentialId.trim(),
    alias: record.alias.trim(),
    usage: record.usage === 'mcp' ? 'mcp' : 'model-provider',
    providerId: typeof record.providerId === 'string' ? record.providerId : '',
    status: record.status === 'revoked' ? 'revoked' : 'active',
    version:
      typeof record.version === 'number' && Number.isInteger(record.version) && record.version >= 1
        ? record.version
        : 1,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : now
  };
}

function normalizeMemoryConnection(raw: unknown): MemoryConnectionRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.connectionId !== 'string' ||
    record.connectionId.trim().length === 0 ||
    typeof record.name !== 'string' ||
    record.name.trim().length === 0
  ) {
    return null;
  }
  const revision =
    typeof record.revision === 'number' &&
    Number.isInteger(record.revision) &&
    record.revision >= 1
      ? record.revision
      : 1;
  return {
    connectionId: record.connectionId.trim(),
    name: record.name.trim(),
    description: typeof record.description === 'string' ? record.description : '',
    archived: record.archived === true,
    revision
  };
}

function parseIncludeArchivedFlag(rawQuery: unknown): boolean {
  if (typeof rawQuery !== 'object' || rawQuery === null) return false;
  const query = rawQuery as Record<string, unknown>;
  const value = query.includeArchived;
  return value === true || value === 'true' || value === '1' || value === 1;
}

function parseIncludeRevokedFlag(rawQuery: unknown): boolean {
  if (typeof rawQuery !== 'object' || rawQuery === null) return false;
  const query = rawQuery as Record<string, unknown>;
  const value = query.includeRevoked;
  return value === true || value === 'true' || value === '1' || value === 1;
}

function parseExpectedRevision(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw badRequest('expectedRevision must be a positive integer');
  }
  return value;
}

function mapRevisionConflict(error: unknown): never {
  if (error instanceof AgentRevisionConflictError) {
    throw conflict(error.message, 'revision_conflict');
  }
  throw error;
}

function mcpSourceLabel(sourcePath: string): string {
  const normalized = sourcePath.split(path.sep).join('/');
  if (normalized.includes('/.claude')) return 'claude';
  if (normalized.includes('/.codex')) return 'codex';
  if (normalized.includes('/.cursor')) return 'cursor';
  if (normalized.includes('/.gemini')) return 'gemini';
  if (normalized.includes('/.config/opencode')) return 'opencode';
  return path.basename(path.dirname(sourcePath)) || 'host';
}

function normalizeMcpValueMap(raw: unknown, label: string): Record<string, McpValue> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw badRequest(`${label} must be an object map`);
  }
  const result: Record<string, McpValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') {
      result[key] = { kind: 'literal', value };
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.kind === 'literal' && typeof record.value === 'string') {
        result[key] = { kind: 'literal', value: record.value };
      } else if (
        record.kind === 'secret' &&
        typeof record.secretKey === 'string' &&
        record.secretKey.trim().length > 0
      ) {
        result[key] = { kind: 'secret', secretKey: record.secretKey.trim() };
      } else {
        throw badRequest(`${label}.${key} must be a string or MCP value`);
      }
    } else {
      throw badRequest(`${label}.${key} must be a string or MCP value`);
    }
  }
  return result;
}

function parseMcpDefinitionForUi(
  name: string,
  rawDefinition: unknown,
  options: { readonly requireName?: boolean } = {}
): Record<string, unknown> {
  if (typeof rawDefinition !== 'object' || rawDefinition === null || Array.isArray(rawDefinition)) {
    throw badRequest('MCP definition must be an object');
  }
  const raw = rawDefinition as Record<string, unknown>;
  const source =
    raw.definition && typeof raw.definition === 'object' && !Array.isArray(raw.definition)
      ? (raw.definition as Record<string, unknown>)
      : raw;
  const typeRaw =
    typeof source.transport === 'string'
      ? source.transport
      : typeof source.type === 'string'
        ? source.type
        : undefined;
  const isHttp =
    typeRaw === 'http' ||
    typeRaw === 'sse' ||
    source.http === true ||
    (source.url !== undefined && source.command === undefined);
  if (isHttp) {
    if (typeof source.url !== 'string' || source.url.trim().length === 0) {
      throw badRequest('MCP HTTP definition requires a non-empty url');
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(source.url.trim());
    } catch {
      throw badRequest('MCP HTTP url is invalid');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw badRequest('MCP HTTP url must use http:// or https://');
    }
    if (
      source.headers !== undefined &&
      (typeof source.headers !== 'object' ||
        source.headers === null ||
        Array.isArray(source.headers))
    ) {
      throw badRequest('MCP headers must be an object map');
    }
    return {
      transport: 'http',
      url: source.url.trim(),
      ...(typeof source.description === 'string' ? { description: source.description } : {}),
      ...(source.headers !== undefined
        ? { headers: normalizeMcpValueMap(source.headers, 'headers') }
        : {})
    };
  }
  if (typeof source.command !== 'string' || source.command.trim().length === 0) {
    throw badRequest('MCP stdio definition requires a non-empty command');
  }
  if (
    source.args !== undefined &&
    (!Array.isArray(source.args) || source.args.some((entry) => typeof entry !== 'string'))
  ) {
    throw badRequest('MCP args must be an array of strings');
  }
  if (source.cwd !== undefined && typeof source.cwd !== 'string') {
    throw badRequest('MCP cwd must be a string');
  }
  return {
    transport: 'stdio',
    command: source.command.trim(),
    ...(typeof source.description === 'string' ? { description: source.description } : {}),
    ...(Array.isArray(source.args) ? { args: [...(source.args as string[])] } : {}),
    ...(typeof source.cwd === 'string' ? { cwd: source.cwd } : {}),
    ...(source.env !== undefined ? { env: normalizeMcpValueMap(source.env, 'env') } : {})
  };
}

function toMcpServerRecord(name: string, definition: Record<string, unknown>): McpServerRecord {
  if (definition.transport === 'http') {
    return {
      name,
      transport: 'http',
      url: String(definition.url ?? ''),
      ...(definition.headers && typeof definition.headers === 'object'
        ? { headers: definition.headers as Readonly<Record<string, McpValue>> }
        : {})
    };
  }
  return {
    name,
    transport: 'stdio',
    command: String(definition.command ?? ''),
    ...(Array.isArray(definition.args) ? { args: [...(definition.args as string[])] } : {}),
    ...(definition.env && typeof definition.env === 'object'
      ? { env: definition.env as Readonly<Record<string, McpValue>> }
      : {})
  };
}

function decodeParam(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function stripMcpResourceId(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('mcp:') ? trimmed.slice('mcp:'.length).trim() : trimmed;
}

function mcpRecordDescription(server: McpServerRecord): string {
  const custom = server.metadata?.description;
  if (typeof custom === 'string' && custom.length > 0) return custom;
  return (
    server.description ||
    (server.transport === 'http' ? server.url : server.command) ||
    ''
  );
}

function toUiMcpItem(server: McpServerRecord): Record<string, unknown> {
  const cwdRaw = (server as { readonly cwd?: unknown }).cwd ?? server.metadata?.cwd;
  const cwd = typeof cwdRaw === 'string' && cwdRaw.length > 0 ? cwdRaw : undefined;
  return {
    name: server.name,
    resourceId: `mcp:${server.name}`,
    kind: 'mcp',
    description: mcpRecordDescription(server),
    archived: server.archived === true,
    revision: server.revision ?? 1,
    configuration: {},
    package: { ...server, ...(cwd ? { cwd } : {}) }
  };
}

function assertMcpHostActionAllowed(request: FastifyRequest): void {
  const rawPeerToken = request.headers['x-sidera-peer-token'];
  const peerToken = Array.isArray(rawPeerToken) ? rawPeerToken[0] : rawPeerToken;
  if (typeof peerToken === 'string' && peerToken.trim().length > 0) {
    throw forbidden(
      'Host-management actions cannot be invoked across machines',
      'federation_host_action_forbidden'
    );
  }
  if (request.accessContext?.authMode !== 'local_loopback') {
    throw forbidden(
      'MCP host-management actions require local loopback access',
      'local_owner_required'
    );
  }
}

function normalizeIncomingMcpRecord(
  name: string,
  rawBody: Record<string, unknown>,
  existing?: McpServerRecord | null
): McpServerRecord {
  const configRaw =
    typeof rawBody.configuration === 'object' &&
    rawBody.configuration !== null &&
    !Array.isArray(rawBody.configuration)
      ? (rawBody.configuration as Record<string, unknown>)
      : null;
  let definitionRaw: unknown;
  if (rawBody.package !== undefined) definitionRaw = rawBody.package;
  else if (rawBody.definition !== undefined) definitionRaw = rawBody.definition;
  else if (configRaw && configRaw.definition !== undefined) definitionRaw = configRaw.definition;
  else if (configRaw && configRaw.package !== undefined) definitionRaw = configRaw.package;
  else if (configRaw && (configRaw.command !== undefined || configRaw.url !== undefined)) {
    definitionRaw = configRaw;
  } else definitionRaw = rawBody;
  const definition = parseMcpDefinitionForUi(name, definitionRaw);
  const record = toMcpServerRecord(name, definition);
  const cwd = typeof definition.cwd === 'string' && definition.cwd.length > 0 ? definition.cwd : undefined;
  const existingMeta = existing?.metadata ?? {};
  const customMetaDescription =
    typeof existingMeta.description === 'string' && existingMeta.description.length > 0
      ? existingMeta.description
      : undefined;
  const bodyDescription =
    typeof rawBody.description === 'string' && rawBody.description.trim().length > 0
      ? rawBody.description.trim()
      : undefined;
  const definitionDescription =
    typeof definition.description === 'string' && definition.description.trim().length > 0
      ? definition.description.trim()
      : undefined;
  const fallbackDescription = record.transport === 'http' ? record.url : record.command;
  const metaDescription =
    bodyDescription ||
    definitionDescription ||
    customMetaDescription ||
    existing?.description ||
    fallbackDescription;
  const existingSources = Array.isArray(existingMeta.sources)
    ? existingMeta.sources.filter((entry): entry is string => typeof entry === 'string')
    : [];
  const sources = Array.isArray(configRaw?.sources)
    ? (configRaw.sources as unknown[]).filter((entry): entry is string => typeof entry === 'string')
    : existingSources;
  const metadata: Record<string, unknown> = {
    ...existingMeta,
    ...(metaDescription ? { description: metaDescription } : {}),
    sources,
    ...(cwd ? { cwd } : {})
  };
  const description = bodyDescription ?? definitionDescription ?? existing?.description;
  return {
    ...record,
    ...(description !== undefined ? { description } : {}),
    metadata
  };
}

export function createConnectionsModule(options: ConnectionsModuleOptions): ConnectionsModule {
  const { mcps, secretStore, profiles } = options;
  const memoryStore =
    options.memoryStore ??
    (options.dataDir ? createMemoryStore(options.dataDir) : createInMemoryMemoryStore());

  const l4Dir = options.dataDir ? path.join(path.resolve(options.dataDir), 'l4') : null;
  const credentialsFile = l4Dir ? path.join(l4Dir, 'credentials-meta.json') : null;
  const memoryConnectionsFile = l4Dir ? path.join(l4Dir, 'memory-connections.json') : null;
  const credentials: CredentialMeta[] = [];
  if (credentialsFile) {
    const loaded = readJsonFile<{ readonly credentials?: unknown[] } | null>(
      credentialsFile,
      null
    );
    if (Array.isArray(loaded?.credentials)) {
      for (const raw of loaded.credentials) {
        const normalized = normalizeCredentialMeta(raw);
        if (normalized) credentials.push(normalized);
      }
    }
  }
  const saveCredentials = (): void => {
    if (!credentialsFile) return;
    writeJsonAtomic0600(credentialsFile, { version: 1, credentials });
  };

  const memoryConnections: MemoryConnectionRecord[] = [];
  if (memoryConnectionsFile) {
    const loaded = readJsonFile<{ readonly connections?: unknown[] } | null>(
      memoryConnectionsFile,
      null
    );
    if (Array.isArray(loaded?.connections)) {
      for (const raw of loaded.connections) {
        const normalized = normalizeMemoryConnection(raw);
        if (normalized) memoryConnections.push(normalized);
      }
    }
  }
  if (!memoryConnections.some((entry) => entry.connectionId === 'mem:default')) {
    memoryConnections.unshift({
      connectionId: 'mem:default',
      name: '共享记忆库',
      description: '工作台本地持久化记忆实体库',
      archived: false,
      revision: 1
    });
  }
  const saveMemoryConnections = (): void => {
    if (!memoryConnectionsFile) return;
    writeJsonAtomic0600(memoryConnectionsFile, {
      version: 1,
      connections: memoryConnections
    });
  };
  if (memoryConnectionsFile) saveMemoryConnections();

  const serializeMemoryConnection = (entry: MemoryConnectionRecord): Record<string, unknown> => ({
    ...entry,
    resourceId: entry.connectionId,
    resourceRef: { resourceId: entry.connectionId, revision: entry.revision }
  });

  const publishCatalog = (resource: string): void => {
    options.uiEvents?.publish('catalog.changed', { resource });
  };

  const discoverMcpRows = async (): Promise<readonly Record<string, unknown>[]> => {
    const discovered = await mcps.discoverHostMcpServers(
      options.hostHomeDir ? { homeDir: options.hostHomeDir } : {}
    );
    const existing = new Set((await mcps.listServers()).map((server) => server.name));
    return discovered.map((item) => {
      const envKeys = [...(item.envKeys ?? [])];
      const headerKeys = [...(item.headerNames ?? [])];
      const summary =
        item.transport === 'http'
          ? (item.url ?? '')
          : [item.command, ...(item.args ?? [])].filter(Boolean).join(' ');
      return {
        key: `${item.sourcePath}::${item.name}`,
        name: item.name,
        source: mcpSourceLabel(item.sourcePath),
        sourcePath: item.sourcePath,
        transport: item.transport,
        summary,
        importable: true,
        status: existing.has(item.name) ? 'already_imported' : 'new',
        hasInlineEnv: envKeys.length > 0 || headerKeys.length > 0 || item.sensitiveKeys.length > 0,
        envKeys,
        headerKeys
      };
    });
  };

  const validateProfileIds = (ids: readonly string[]): void => {
    if (ids.length === 0) return;
    if (!profiles) {
      throw badRequest('Profiles registry is not configured for MCP assignment', 'profiles_unavailable');
    }
    for (const id of ids) {
      if (!profiles.getProfile(id)) {
        throw notFound(`Profile not found: ${id}`, 'profile_not_found');
      }
    }
  };

  const assignMcpToProfiles = (
    ids: readonly string[],
    serverName: string
  ): readonly AgentProfile[] => {
    if (!profiles || ids.length === 0) return [];
    validateProfileIds(ids);
    const updated: AgentProfile[] = [];
    for (const id of ids) {
      const profile = profiles.getProfile(id);
      if (!profile) continue;
      const current = Array.isArray(profile.mcpServerNames) ? profile.mcpServerNames : [];
      const next = current.includes(serverName) ? [...current] : [...current, serverName];
      updated.push(profiles.upsertProfile({ ...profile, mcpServerNames: next }));
    }
    return updated;
  };

  const stripAssignmentFields = (body: Record<string, unknown>): Record<string, unknown> => {
    const {
      assignToProfileIds: _assignToProfileIds,
      profileIds: _profileIds,
      ...rest
    } = body;
    return rest;
  };

  return {
    name: 'connections',

    register(app: FastifyInstance): void {
      app.get('/api/mcp/host-discovered', async () => wrapUiData(await discoverMcpRows()));

      app.post('/api/mcp/import-host', async (request) => {
        const body = asRecord(request.body);
        if (!Array.isArray(body.keys)) {
          throw badRequest('keys must be an array of discovered MCP keys');
        }
        const discovered = await mcps.discoverHostMcpServers(
          options.hostHomeDir ? { homeDir: options.hostHomeDir } : {}
        );
        const byKey = new Map<string, (typeof discovered)[number]>();
        for (const item of discovered) {
          byKey.set(`${item.sourcePath}::${item.name}`, item);
        }
        let created = 0;
        for (const rawKey of body.keys) {
          if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
            throw badRequest('keys entries must be non-empty strings');
          }
          const key = rawKey.trim();
          const item = byKey.get(key) ?? discovered.find((entry) => entry.sourcePath === key);
          if (!item) continue;
          const env: Record<string, McpValue> | undefined =
            item.envKeys && item.envKeys.length > 0
              ? Object.fromEntries(
                  item.envKeys.map((entry) => [
                    entry,
                    { kind: 'literal' as const, value: '' }
                  ])
                )
              : undefined;
          const headers: Record<string, McpValue> | undefined =
            item.headerNames && item.headerNames.length > 0
              ? Object.fromEntries(
                  item.headerNames.map((entry) => [
                    entry,
                    { kind: 'literal' as const, value: '' }
                  ])
                )
              : undefined;
          const summary =
            item.transport === 'http'
              ? (item.url ?? '')
              : [item.command, ...(item.args ?? [])].filter(Boolean).join(' ');
          const metadata = {
            description: summary,
            sources: [mcpSourceLabel(item.sourcePath)]
          };
          const record: McpServerRecord =
            item.transport === 'http'
              ? {
                  name: item.name,
                  transport: 'http',
                  url: item.url ?? '',
                  metadata,
                  ...(headers ? { headers } : {})
                }
              : {
                  name: item.name,
                  transport: 'stdio',
                  command: item.command ?? 'npx',
                  metadata,
                  ...(item.args ? { args: [...item.args] } : {}),
                  ...(env ? { env } : {})
                };
          await mcps.upsertServer(record);
          created += 1;
        }
        if (created > 0) publishCatalog('resources');
        return wrapUiData({ counts: { created } });
      });

      app.post('/api/mcp/parse-json', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.json !== 'string' || body.json.trim().length === 0) {
          throw badRequest('json must be a non-empty string');
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(body.json) as unknown;
        } catch {
          throw badRequest('Invalid MCP JSON', 'invalid_mcp_json');
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw badRequest('MCP JSON must be an object', 'invalid_mcp_json');
        }
        const root = parsed as Record<string, unknown>;
        const entries: Array<{ readonly name: string; readonly def: unknown }> = [];
        const serversMap =
          root.mcpServers && typeof root.mcpServers === 'object' && !Array.isArray(root.mcpServers)
            ? (root.mcpServers as Record<string, unknown>)
            : root.servers && typeof root.servers === 'object' && !Array.isArray(root.servers)
              ? (root.servers as Record<string, unknown>)
              : null;
        if (serversMap) {
          for (const [name, def] of Object.entries(serversMap)) {
            entries.push({ name, def });
          }
        } else if (
          typeof root.name === 'string' &&
          root.name.trim().length > 0 &&
          (root.command !== undefined || root.url !== undefined)
        ) {
          entries.push({ name: root.name.trim(), def: root });
        } else if (root.command !== undefined || root.url !== undefined) {
          entries.push({ name: 'mcp-server', def: root });
        } else {
          const keys = Object.keys(root);
          if (keys.length === 1) {
            const only = root[keys[0]!];
            if (typeof only === 'object' && only !== null && !Array.isArray(only)) {
              entries.push({ name: keys[0]!, def: only });
            }
          }
        }
        if (entries.length === 0) {
          throw badRequest('No MCP server definitions found in JSON', 'invalid_mcp_json');
        }
        const servers = entries.map(({ name, def }) => {
          if (name.trim().length === 0) {
            throw badRequest('MCP server name must be a non-empty string', 'invalid_mcp_json');
          }
          return {
            name: name.trim(),
            definition: parseMcpDefinitionForUi(name.trim(), def)
          };
        });
        return wrapUiData({ servers });
      });

      app.post('/api/mcp/probe', async (request) => {
        const rawPeerToken = request.headers['x-sidera-peer-token'];
        const peerToken = Array.isArray(rawPeerToken) ? rawPeerToken[0] : rawPeerToken;
        if (typeof peerToken === 'string' && peerToken.trim().length > 0) {
          throw forbidden(
            'Host-management actions cannot be invoked across machines',
            'federation_host_action_forbidden'
          );
        }
        if (request.accessContext?.authMode !== 'local_loopback') {
          throw forbidden(
            'MCP probing requires local loopback access',
            'local_owner_required'
          );
        }
        const body = optionalRecord(request.body);
        let target: string | McpServerRecord;
        if (typeof body.resourceId === 'string' && body.resourceId.trim().length > 0) {
          const rawId = body.resourceId.trim();
          const name = rawId.startsWith('mcp:') ? rawId.slice('mcp:'.length).trim() : rawId;
          const server = await mcps.getServer(name);
          if (!server) throw notFound(`MCP server not found: ${name}`, 'mcp_not_found');
          target = server;
        } else if (
          typeof body.definition === 'object' &&
          body.definition !== null &&
          !Array.isArray(body.definition)
        ) {
          if (request.accessContext?.authMode !== 'local_loopback') {
            throw forbidden(
              'Inline MCP server definitions require local loopback access',
              'local_owner_required'
            );
          }
          const definition = parseMcpDefinitionForUi('inline-probe', body.definition);
          target = toMcpServerRecord('inline-probe', definition);
        } else if (typeof body.name === 'string' && body.name.trim().length > 0) {
          target = body.name.trim();
        } else {
          throw badRequest('Provide a resourceId or definition to probe');
        }
        if (body.timeoutMs !== undefined) {
          if (
            typeof body.timeoutMs !== 'number' ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0
          ) {
            throw badRequest('timeoutMs must be a positive number');
          }
        }
        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 8000;
        const result = await mcps.probeServer(target, { secretStore, timeoutMs });
        return wrapUiData({
          ok: result.ok,
          status: result.ok ? '连接成功' : '连接失败',
          message: result.ok
            ? `连接成功 · 发现 ${result.tools?.length ?? 0} 个工具`
            : result.error || '连接失败',
          tools: result.tools ?? []
        });
      });

      app.get('/api/credentials', async (request) => {
        const includeRevoked = parseIncludeRevokedFlag(request.query);
        return wrapUiData(
          credentials
            .filter((credential) => includeRevoked || credential.status === 'active')
            .map((credential) => ({ ...credential }))
        );
      });

      app.post('/api/credentials', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.alias !== 'string' || body.alias.trim().length === 0) {
          throw badRequest('alias must be a non-empty string');
        }
        const usage = body.usage === undefined ? 'model-provider' : body.usage;
        if (usage !== 'model-provider' && usage !== 'mcp') {
          throw badRequest('usage must be model-provider or mcp');
        }
        if (body.providerId !== undefined && typeof body.providerId !== 'string') {
          throw badRequest('providerId must be a string');
        }
        const now = new Date().toISOString();
        const credential: CredentialMeta = {
          credentialId: `cred-${randomUUID()}`,
          alias: body.alias.trim(),
          usage,
          providerId: typeof body.providerId === 'string' ? body.providerId.trim() : '',
          status: 'active',
          version: 1,
          createdAt: now,
          updatedAt: now
        };
        credentials.push(credential);
        saveCredentials();
        publishCatalog('credentials');
        return wrapUiData({ ...credential });
      });

      app.put('/api/credentials/:credentialId/secret', async (request) => {
        const params = (request.params ?? {}) as { credentialId?: string };
        const credentialId =
          typeof params.credentialId === 'string' ? params.credentialId.trim() : '';
        if (credentialId.length === 0) throw badRequest('credentialId is required');
        const index = credentials.findIndex((entry) => entry.credentialId === credentialId);
        if (index < 0) throw notFound(`Credential not found: ${credentialId}`, 'credential_not_found');
        const existing = credentials[index]!;
        const body = asRecord(request.body);
        if (typeof body.secret !== 'string' || body.secret.length === 0) {
          throw badRequest('secret must be a non-empty string');
        }
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== 'number' ||
            !Number.isInteger(body.expectedVersion) ||
            body.expectedVersion < 1
          ) {
            throw badRequest('expectedVersion must be a positive integer');
          }
          if (body.expectedVersion !== existing.version) {
            throw conflict(
              `Credential version conflict: expected ${body.expectedVersion}, current ${existing.version}`,
              'revision_conflict'
            );
          }
        }
        await secretStore.setSecret(existing.credentialId, body.secret);
        await secretStore.setSecret(existing.alias, body.secret);
        const updated: CredentialMeta = {
          ...existing,
          version: existing.version + 1,
          updatedAt: new Date().toISOString()
        };
        credentials[index] = updated;
        saveCredentials();
        publishCatalog('credentials');
        return wrapUiData({ ...updated });
      });

      app.post('/api/credentials/:credentialId/revoke', async (request) => {
        const params = (request.params ?? {}) as { credentialId?: string };
        const credentialId =
          typeof params.credentialId === 'string' ? params.credentialId.trim() : '';
        if (credentialId.length === 0) throw badRequest('credentialId is required');
        const index = credentials.findIndex((entry) => entry.credentialId === credentialId);
        if (index < 0) throw notFound(`Credential not found: ${credentialId}`, 'credential_not_found');
        const existing = credentials[index]!;
        const body = optionalRecord(request.body);
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== 'number' ||
            !Number.isInteger(body.expectedVersion) ||
            body.expectedVersion < 1
          ) {
            throw badRequest('expectedVersion must be a positive integer');
          }
          if (body.expectedVersion !== existing.version) {
            throw conflict(
              `Credential version conflict: expected ${body.expectedVersion}, current ${existing.version}`,
              'revision_conflict'
            );
          }
        }
        await secretStore.deleteSecret(existing.credentialId);
        const otherActiveWithAlias = credentials.some(
          (entry) =>
            entry.credentialId !== existing.credentialId &&
            entry.alias === existing.alias &&
            entry.status === 'active'
        );
        if (!otherActiveWithAlias) {
          try {
            await secretStore.deleteSecret(existing.alias);
          } catch {
            // Best-effort alias cleanup.
          }
        }
        const updated: CredentialMeta = {
          ...existing,
          status: 'revoked',
          updatedAt: new Date().toISOString()
        };
        credentials[index] = updated;
        saveCredentials();
        publishCatalog('credentials');
        return wrapUiData({ ...updated });
      });

      app.get('/api/memory-connections', async (request) => {
        const includeArchived = parseIncludeArchivedFlag(request.query);
        return wrapUiData(
          memoryConnections
            .filter((entry) => includeArchived || !entry.archived)
            .map(serializeMemoryConnection)
        );
      });

      app.post('/api/memory-connections', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          throw badRequest('name must be a non-empty string');
        }
        if (body.description !== undefined && typeof body.description !== 'string') {
          throw badRequest('description must be a string');
        }
        const entry: MemoryConnectionRecord = {
          connectionId: `mem:${randomUUID()}`,
          name: body.name.trim(),
          description: typeof body.description === 'string' ? body.description : '',
          archived: false,
          revision: 1
        };
        memoryConnections.push(entry);
        saveMemoryConnections();
        publishCatalog('resources');
        return wrapUiData(serializeMemoryConnection(entry));
      });

      app.post('/api/memory-connections/:connectionId/archive', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        const index = memoryConnections.findIndex((entry) => entry.connectionId === connectionId);
        if (index < 0) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        const existing = memoryConnections[index]!;
        const body = optionalRecord(request.body);
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== existing.revision) {
            throw conflict(
              `Memory connection revision conflict: expected ${body.expectedRevision}, current ${existing.revision}`,
              'revision_conflict'
            );
          }
        }
        const updated: MemoryConnectionRecord = {
          ...existing,
          archived: true,
          revision: existing.revision + 1
        };
        memoryConnections[index] = updated;
        saveMemoryConnections();
        publishCatalog('resources');
        return wrapUiData(serializeMemoryConnection(updated));
      });

      app.post('/api/memory-connections/:connectionId/unarchive', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        const index = memoryConnections.findIndex((entry) => entry.connectionId === connectionId);
        if (index < 0) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        const existing = memoryConnections[index]!;
        const body = optionalRecord(request.body);
        if (body.expectedRevision !== undefined) {
          if (
            typeof body.expectedRevision !== 'number' ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1
          ) {
            throw badRequest('expectedRevision must be a positive integer');
          }
          if (body.expectedRevision !== existing.revision) {
            throw conflict(
              `Memory connection revision conflict: expected ${body.expectedRevision}, current ${existing.revision}`,
              'revision_conflict'
            );
          }
        }
        const updated: MemoryConnectionRecord = {
          ...existing,
          archived: false,
          revision: existing.revision + 1
        };
        memoryConnections[index] = updated;
        saveMemoryConnections();
        publishCatalog('resources');
        return wrapUiData(serializeMemoryConnection(updated));
      });

      app.delete('/api/memory-connections/:connectionId', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        if (connectionId === 'mem:default') {
          throw badRequest(
            'The default memory connection cannot be deleted',
            'cannot_delete_default_memory'
          );
        }
        const index = memoryConnections.findIndex((entry) => entry.connectionId === connectionId);
        if (index < 0) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        memoryConnections.splice(index, 1);
        saveMemoryConnections();
        publishCatalog('resources');
        return wrapUiData({ deleted: true, connectionId });
      });

      app.get('/api/memory-connections/:connectionId/items', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        if (!memoryConnections.some((entry) => entry.connectionId === connectionId)) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        const groups = new Map<
          string,
          { readonly name: string; readonly entityType: string; readonly observations: string[] }
        >();
        for (const entry of memoryStore.list()) {
          if (entry.scopeTarget !== connectionId) continue;
          let group = groups.get(entry.title);
          if (!group) {
            group = { name: entry.title, entityType: entry.scope, observations: [] };
            groups.set(entry.title, group);
          }
          group.observations.push(entry.content);
        }
        return wrapUiData({ entities: [...groups.values()] });
      });

      app.post('/api/memory-connections/:connectionId/items', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        if (!memoryConnections.some((entry) => entry.connectionId === connectionId)) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        const body = asRecord(request.body);
        if (typeof body.entityName !== 'string' || body.entityName.trim().length === 0) {
          throw badRequest('entityName must be a non-empty string');
        }
        if (typeof body.observation !== 'string' || body.observation.trim().length === 0) {
          throw badRequest('observation must be a non-empty string');
        }
        memoryStore.create({
          title: body.entityName.trim(),
          content: body.observation.trim(),
          scope: 'global',
          scopeTarget: connectionId
        });
        return wrapUiData({ added: true });
      });

      app.post('/api/memory-connections/:connectionId/items/delete', async (request) => {
        const params = (request.params ?? {}) as { connectionId?: string };
        const connectionId =
          typeof params.connectionId === 'string' ? params.connectionId.trim() : '';
        if (connectionId.length === 0) throw badRequest('connectionId is required');
        if (!memoryConnections.some((entry) => entry.connectionId === connectionId)) {
          throw notFound(`Memory connection not found: ${connectionId}`, 'memory_connection_not_found');
        }
        const body = asRecord(request.body);
        if (typeof body.entityName !== 'string' || body.entityName.trim().length === 0) {
          throw badRequest('entityName must be a non-empty string');
        }
        if (typeof body.observation !== 'string' || body.observation.trim().length === 0) {
          throw badRequest('observation must be a non-empty string');
        }
        const entityName = body.entityName.trim();
        const observation = body.observation.trim();
        const matches = memoryStore
          .list()
          .filter(
            (entry) =>
              entry.scopeTarget === connectionId &&
              entry.title === entityName &&
              entry.content === observation
          );
        let deleted = 0;
        for (const entry of matches) {
          if (memoryStore.remove(entry.id)) deleted += 1;
        }
        return wrapUiData({ deleted: deleted > 0 });
      });

      app.get('/api/connections/mcp-templates', async () => ({
        templates: MCP_TEMPLATES.map((template) => ({
          ...template,
          ...(template.args ? { args: [...template.args] } : {}),
          ...(template.env ? { env: { ...template.env } } : {}),
          ...(template.headers ? { headers: { ...template.headers } } : {})
        }))
      }));

      app.get('/api/connections/mcps', async (request) => {
        if (isUiClientRequest(request)) {
          const includeArchived = parseIncludeArchivedFlag(request.query);
          const list = await mcps.listServers();
          const filtered = includeArchived ? list : list.filter((server) => server.archived !== true);
          return wrapUiData(filtered.map((server) => toUiMcpItem(server)));
        }
        return {
          mcps: await mcps.listServers()
        };
      });

      app.post('/api/connections/mcps', async (request) => {
        const ui = isUiClientRequest(request);
        assertMcpHostActionAllowed(request);
        const rawBody = asRecord(request.body);
        const assignIds = normalizeProfileIds(
          rawBody.assignToProfileIds ?? rawBody.profileIds
        );
        validateProfileIds(assignIds);
        const body = stripAssignmentFields(rawBody);
        const expectedRevision = parseExpectedRevision(rawBody.expectedRevision);
        const nameRaw =
          typeof rawBody.name === 'string' && rawBody.name.trim().length > 0
            ? rawBody.name.trim()
            : '';
        const wrapped =
          ui ||
          body.package !== undefined ||
          body.definition !== undefined ||
          body.configuration !== undefined ||
          (body.transport === undefined && (body.command !== undefined || body.url !== undefined));
        const record = wrapped
          ? normalizeIncomingMcpRecord(nameRaw, body)
          : (body as unknown as McpServerRecord);
        const server = await (async (): Promise<McpServerRecord> => {
          try {
            return await mcps.upsertServer(
              record,
              expectedRevision !== undefined ? { expectedRevision } : undefined
            );
          } catch (error) {
            return mapRevisionConflict(error);
          }
        })();
        publishCatalog('resources');
        const assignedProfiles = assignMcpToProfiles(assignIds, server.name);
        if (ui) return wrapUiData(toUiMcpItem(server));
        return {
          server,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });

      app.put('/api/connections/mcps/:name', async (request) => {
        const ui = isUiClientRequest(request);
        assertMcpHostActionAllowed(request);
        const params = (request.params ?? {}) as { name?: string };
        const rawName = typeof params.name === 'string' ? params.name.trim() : '';
        const name = rawName.length > 0 ? stripMcpResourceId(decodeParam(rawName)) : '';
        if (name.length === 0) throw badRequest('name is required');
        const rawBody = asRecord(request.body);
        if (rawBody.name !== undefined && rawBody.name !== name) {
          throw badRequest('Server name must match the route parameter');
        }
        const assignIds = normalizeProfileIds(
          rawBody.assignToProfileIds ?? rawBody.profileIds
        );
        validateProfileIds(assignIds);
        const body = stripAssignmentFields(rawBody);
        const expectedRevision = parseExpectedRevision(rawBody.expectedRevision);
        const existing = (await mcps.getServer(name)) ?? null;
        if (ui && !existing) {
          throw notFound(`MCP server not found: ${name}`, 'mcp_not_found');
        }
        if (expectedRevision !== undefined) {
          const currentRevision = existing ? (existing.revision ?? 1) : 0;
          if (expectedRevision !== currentRevision) {
            throw conflict(
              `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const wrapped =
          ui ||
          body.package !== undefined ||
          body.definition !== undefined ||
          body.configuration !== undefined ||
          (body.transport === undefined && (body.command !== undefined || body.url !== undefined));
        const record = wrapped
          ? normalizeIncomingMcpRecord(name, body, existing)
          : ({
              ...body,
              name
            } as unknown as McpServerRecord);
        const server = await (async (): Promise<McpServerRecord> => {
          try {
            return await mcps.upsertServer(
              record,
              expectedRevision !== undefined ? { expectedRevision } : undefined
            );
          } catch (error) {
            return mapRevisionConflict(error);
          }
        })();
        publishCatalog('resources');
        const assignedProfiles = assignMcpToProfiles(assignIds, server.name);
        if (ui) return wrapUiData(toUiMcpItem(server));
        return {
          server,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });

      for (const action of ['archive', 'unarchive'] as const) {
        app.post(`/api/connections/mcps/:name/${action}`, async (request) => {
          const ui = isUiClientRequest(request);
          assertMcpHostActionAllowed(request);
          const params = (request.params ?? {}) as { name?: string };
          const rawName = typeof params.name === 'string' ? params.name.trim() : '';
          const name = rawName.length > 0 ? stripMcpResourceId(decodeParam(rawName)) : '';
          if (name.length === 0) throw badRequest('name is required');
          const existing = await mcps.getServer(name);
          if (!existing) throw notFound(`MCP server not found: ${name}`, 'mcp_not_found');
          const body = optionalRecord(request.body);
          const expectedRevision = parseExpectedRevision(body.expectedRevision);
          if (expectedRevision !== undefined) {
            const currentRevision = existing.revision ?? 1;
            if (expectedRevision !== currentRevision) {
              throw conflict(
                `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
                'revision_conflict'
              );
            }
          }
          const server = await (async (): Promise<McpServerRecord> => {
            try {
              return await mcps.setArchived(
                name,
                action === 'archive',
                expectedRevision !== undefined ? { expectedRevision } : undefined
              );
            } catch (error) {
              return mapRevisionConflict(error);
            }
          })();
          publishCatalog('resources');
          if (ui) return wrapUiData(toUiMcpItem(server));
          return { server, ...server };
        });
      }

      app.delete('/api/connections/mcps/:name', async (request) => {
        const ui = isUiClientRequest(request);
        assertMcpHostActionAllowed(request);
        const params = (request.params ?? {}) as { name?: string };
        const rawName = typeof params.name === 'string' ? params.name.trim() : '';
        const name = rawName.length > 0 ? stripMcpResourceId(decodeParam(rawName)) : '';
        if (name.length === 0) throw badRequest('name is required');
        if (ui) {
          const existing = await mcps.getServer(name);
          if (!existing) throw notFound(`MCP server not found: ${name}`, 'mcp_not_found');
          await mcps.removeServer(existing.name);
          publishCatalog('resources');
          return wrapUiData({
            deleted: true,
            name: existing.name,
            resourceId: `mcp:${existing.name}`
          });
        }
        const removed = await mcps.removeServer(name);
        if (removed) publishCatalog('resources');
        return { removed, name };
      });

      app.post('/api/connections/mcps/probe', async (request) => {
        const body = optionalRecord(request.body);
        if (
          request.accessContext?.authMode !== 'local_loopback' &&
          body.server !== undefined
        ) {
          throw forbidden(
            'Inline MCP server definitions require local loopback access',
            'local_owner_required'
          );
        }
        if (body.timeoutMs !== undefined) {
          if (
            typeof body.timeoutMs !== 'number' ||
            !Number.isFinite(body.timeoutMs) ||
            body.timeoutMs <= 0
          ) {
            throw badRequest('timeoutMs must be a positive number');
          }
        }
        let target: string | McpServerRecord;
        if (typeof body.name === 'string' && body.name.trim().length > 0) {
          target = body.name.trim();
        } else if (
          typeof body.server === 'object' &&
          body.server !== null &&
          !Array.isArray(body.server)
        ) {
          target = body.server as unknown as McpServerRecord;
        } else {
          throw badRequest('Provide a server name or server definition to probe');
        }
        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 8000;
        return mcps.probeServer(target, { secretStore, timeoutMs });
      });

      app.get('/api/connections/mcps-host/discover', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const sources = queryValues(query.sources);
        const homeDir =
          typeof query.homeDir === 'string' && query.homeDir.trim().length > 0
            ? query.homeDir.trim()
            : undefined;
        const homeDirProvided = Array.isArray(query.homeDir)
          ? query.homeDir.some((entry) => typeof entry === 'string' && entry.trim().length > 0)
          : homeDir !== undefined;
        if (
          request.accessContext?.authMode !== 'local_loopback' &&
          (sources.length > 0 || homeDirProvided)
        ) {
          throw forbidden(
            'Custom host discovery paths require local loopback access',
            'local_owner_required'
          );
        }
        const discovered =
          sources.length > 0
            ? await mcps.discoverHostMcpServers({ sources })
            : homeDir !== undefined
              ? await mcps.discoverHostMcpServers({ homeDir })
              : await mcps.discoverHostMcpServers();
        return { mcps: discovered };
      });

      app.get('/api/connections/memories', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        if (query.q !== undefined && typeof query.q !== 'string') {
          throw badRequest('q must be a string');
        }
        let scope: MemoryScope | undefined;
        if (query.scope !== undefined && query.scope !== '') {
          if (!isMemoryScope(query.scope)) {
            throw badRequest('scope must be global, project, or role');
          }
          scope = query.scope;
        }
        const q = typeof query.q === 'string' && query.q.trim().length > 0 ? query.q.trim() : undefined;
        const memories = memoryStore.list({
          ...(q ? { q } : {}),
          ...(scope ? { scope } : {})
        });
        return { memories };
      });

      app.post('/api/connections/memories', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
          throw badRequest('title must be a non-empty string');
        }
        if (typeof body.content !== 'string' || body.content.trim().length === 0) {
          throw badRequest('content must be a non-empty string');
        }
        const scopeRaw = body.scope === undefined ? 'global' : body.scope;
        if (!isMemoryScope(scopeRaw)) {
          throw badRequest('scope must be global, project, or role');
        }
        const scopeTarget = normalizeScopeTarget(body.scopeTarget);
        const tags = normalizeTags(body.tags);
        const memory = memoryStore.create({
          title: body.title,
          content: body.content,
          scope: scopeRaw,
          ...(scopeTarget !== undefined ? { scopeTarget } : {}),
          ...(tags !== undefined ? { tags } : {})
        });
        return { memory, id: memory.id };
      });

      app.put('/api/connections/memories/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('id is required');
        const existing = memoryStore.get(id);
        if (!existing) throw notFound(`Memory not found: ${id}`, 'memory_not_found');
        const body = asRecord(request.body);
        const patch: {
          title?: string;
          content?: string;
          scope?: MemoryScope;
          scopeTarget?: string | null;
          tags?: readonly string[];
        } = {};
        if (body.title !== undefined) {
          if (typeof body.title !== 'string' || body.title.trim().length === 0) {
            throw badRequest('title must be a non-empty string');
          }
          patch.title = body.title;
        }
        if (body.content !== undefined) {
          if (typeof body.content !== 'string' || body.content.trim().length === 0) {
            throw badRequest('content must be a non-empty string');
          }
          patch.content = body.content;
        }
        if (body.scope !== undefined) {
          if (!isMemoryScope(body.scope)) {
            throw badRequest('scope must be global, project, or role');
          }
          patch.scope = body.scope;
        }
        if (body.scopeTarget !== undefined) {
          patch.scopeTarget = normalizeScopeTarget(body.scopeTarget) ?? null;
        }
        if (body.tags !== undefined) {
          patch.tags = normalizeTags(body.tags) ?? [];
        }
        const memory = memoryStore.update(id, patch);
        if (!memory) throw notFound(`Memory not found: ${id}`, 'memory_not_found');
        return { memory };
      });

      app.delete('/api/connections/memories/:id', async (request) => {
        const params = (request.params ?? {}) as { id?: string };
        const id = typeof params.id === 'string' ? params.id.trim() : '';
        if (id.length === 0) throw badRequest('id is required');
        const removed = memoryStore.remove(id);
        return { removed, id };
      });

      app.get('/api/connections/secrets', async () => ({
        keys: await secretStore.listSecretKeys()
      }));

      app.put('/api/connections/secrets/:key', async (request) => {
        const params = (request.params ?? {}) as { key?: string };
        const key = typeof params.key === 'string' ? params.key.trim() : '';
        if (key.length === 0) throw badRequest('key is required');
        const body = asRecord(request.body);
        if (typeof body.value !== 'string') {
          throw badRequest('value must be a string');
        }
        await secretStore.setSecret(key, body.value);
        return { key, saved: true };
      });

      app.delete('/api/connections/secrets/:key', async (request) => {
        const params = (request.params ?? {}) as { key?: string };
        const key = typeof params.key === 'string' ? params.key.trim() : '';
        if (key.length === 0) throw badRequest('key is required');
        await secretStore.deleteSecret(key);
        return { key, deleted: true };
      });
    }
  };
}

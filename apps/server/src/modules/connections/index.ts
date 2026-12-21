import type { FastifyInstance } from 'fastify';
import type {
  AgentProfile,
  AgentProfileRegistry,
  McpRegistry,
  McpServerRecord,
  SecretStorePort
} from '@sidera/agent';
import { asRecord, badRequest, forbidden, notFound, optionalRecord } from '../../shared/http-errors.js';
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

export function createConnectionsModule(options: ConnectionsModuleOptions): ConnectionsModule {
  const { mcps, secretStore, profiles } = options;
  const memoryStore =
    options.memoryStore ??
    (options.dataDir ? createMemoryStore(options.dataDir) : createInMemoryMemoryStore());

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
      app.get('/api/connections/mcp-templates', async () => ({
        templates: MCP_TEMPLATES.map((template) => ({
          ...template,
          ...(template.args ? { args: [...template.args] } : {}),
          ...(template.env ? { env: { ...template.env } } : {}),
          ...(template.headers ? { headers: { ...template.headers } } : {})
        }))
      }));

      app.get('/api/connections/mcps', async () => ({
        mcps: await mcps.listServers()
      }));

      app.post('/api/connections/mcps', async (request) => {
        const rawBody = asRecord(request.body);
        const assignIds = normalizeProfileIds(
          rawBody.assignToProfileIds ?? rawBody.profileIds
        );
        validateProfileIds(assignIds);
        const body = stripAssignmentFields(rawBody);
        const server = await mcps.upsertServer(body as unknown as McpServerRecord);
        const assignedProfiles = assignMcpToProfiles(assignIds, server.name);
        return {
          server,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });

      app.put('/api/connections/mcps/:name', async (request) => {
        const params = (request.params ?? {}) as { name?: string };
        const name = typeof params.name === 'string' ? params.name.trim() : '';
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
        const server = await mcps.upsertServer({
          ...body,
          name
        } as unknown as McpServerRecord);
        const assignedProfiles = assignMcpToProfiles(assignIds, server.name);
        return {
          server,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });

      app.delete('/api/connections/mcps/:name', async (request) => {
        const params = (request.params ?? {}) as { name?: string };
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        if (name.length === 0) throw badRequest('name is required');
        const removed = await mcps.removeServer(name);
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

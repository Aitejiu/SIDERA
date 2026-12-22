import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  AgentRevisionConflictError,
  type McpRegistry,
  type McpServerRecord,
  type McpValue,
  type SkillEntryRecord,
  type SkillRegistry
} from '@sidera/agent';
import {
  asRecord,
  badRequest,
  conflict,
  forbidden,
  notFound,
  optionalRecord
} from '../../shared/http-errors.js';
import { wrapUiData, type UiEventBus } from '../../shared/ui-events.js';

export interface ResourcesModuleOptions {
  readonly skills: SkillRegistry;
  readonly mcps: McpRegistry;
  readonly dataDir: string;
  readonly uiEvents?: UiEventBus;
}

export interface ResourcesModule {
  readonly name: 'resources';
  register(app: FastifyInstance): void;
}

interface PackageFile {
  readonly path: string;
  readonly encoding: 'utf8' | 'base64';
  readonly content: string;
  readonly sizeBytes: number;
}

interface SkillPackage {
  readonly format: 'sidera-skill-v1';
  readonly totalBytes: number;
  readonly files: readonly PackageFile[];
}

function decodeParam(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseResourceId(raw: string): { readonly kind: 'skill' | 'mcp'; readonly id: string } {
  const value = decodeParam(raw.trim());
  if (value.startsWith('skill:')) {
    const id = value.slice('skill:'.length).trim();
    if (id.length === 0) throw badRequest('Skill resourceId is missing slug', 'invalid_resource_id');
    return { kind: 'skill', id };
  }
  if (value.startsWith('mcp:')) {
    const id = value.slice('mcp:'.length).trim();
    if (id.length === 0) throw badRequest('MCP resourceId is missing name', 'invalid_resource_id');
    return { kind: 'mcp', id };
  }
  throw badRequest('resourceId must start with skill: or mcp:', 'invalid_resource_id');
}

function parseIncludeArchived(rawQuery: unknown): boolean {
  if (typeof rawQuery !== 'object' || rawQuery === null) return false;
  const query = rawQuery as Record<string, unknown>;
  const value = query.includeArchived;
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

function readSkillPackage(skills: SkillRegistry, slug: string): SkillPackage {
  let fileMap: Readonly<Record<string, Uint8Array>>;
  try {
    fileMap = skills.readSkillFiles(slug);
  } catch {
    fileMap = {};
  }
  const files: PackageFile[] = [];
  for (const relPath of Object.keys(fileMap).sort()) {
    const bytes = fileMap[relPath]!;
    const buffer = Buffer.from(bytes);
    const text = buffer.toString('utf8');
    const utf8 = !buffer.includes(0) && Buffer.from(text, 'utf8').equals(buffer);
    files.push({
      path: relPath,
      encoding: utf8 ? 'utf8' : 'base64',
      content: utf8 ? text : buffer.toString('base64'),
      sizeBytes: buffer.length
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    format: 'sidera-skill-v1',
    totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
    files
  };
}

function normalizeValueMap(raw: unknown, label: string): Record<string, McpValue> | undefined {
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

function normalizeMcpPackage(name: string, rawPackage: unknown): McpServerRecord {
  if (typeof rawPackage !== 'object' || rawPackage === null || Array.isArray(rawPackage)) {
    throw badRequest('package must be an MCP server definition');
  }
  const raw = rawPackage as Record<string, unknown>;
  const source =
    raw.definition && typeof raw.definition === 'object' && !Array.isArray(raw.definition)
      ? (raw.definition as Record<string, unknown>)
      : raw;
  const description = typeof source.description === 'string' ? source.description : undefined;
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
      throw badRequest('MCP http package requires a non-empty url');
    }
    const headers = normalizeValueMap(source.headers, 'headers');
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      transport: 'http',
      url: source.url.trim(),
      ...(headers !== undefined ? { headers } : {})
    };
  }
  if (typeof source.command !== 'string' || source.command.trim().length === 0) {
    throw badRequest('MCP stdio package requires a non-empty command');
  }
  if (
    source.args !== undefined &&
    (!Array.isArray(source.args) || source.args.some((entry) => typeof entry !== 'string'))
  ) {
    throw badRequest('MCP args must be an array of strings');
  }
  const env = normalizeValueMap(source.env, 'env');
  return {
    name,
    ...(description !== undefined ? { description } : {}),
    transport: 'stdio',
    command: source.command.trim(),
    ...(Array.isArray(source.args) ? { args: [...(source.args as string[])] } : {}),
    ...(env !== undefined ? { env } : {})
  };
}

function skillSources(skill: SkillEntryRecord): string[] {
  const sources = skill.metadata?.sources;
  return Array.isArray(sources)
    ? sources.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function skillDescription(skill: SkillEntryRecord): string {
  const custom = skill.metadata?.description;
  return typeof custom === 'string' && custom.length > 0 ? custom : skill.description;
}

function mcpDescription(server: McpServerRecord): string {
  const custom = server.metadata?.description;
  if (typeof custom === 'string' && custom.length > 0) return custom;
  return (
    server.description ||
    (server.transport === 'http' ? server.url : server.command) ||
    ''
  );
}

export function createResourcesModule(options: ResourcesModuleOptions): ResourcesModule {
  const { skills, mcps } = options;

  const skillResource = (skill: SkillEntryRecord): Record<string, unknown> => {
    let packageHash: string | undefined;
    try {
      packageHash = skills.computePackageHash(skill.slug);
    } catch {
      packageHash = undefined;
    }
    return {
      resourceId: `skill:${skill.slug}`,
      kind: 'skill',
      name: skill.name,
      description: skillDescription(skill),
      archived: skill.archived === true,
      revision: skill.revision ?? 1,
      configuration: {
        slug: skill.slug,
        sources: skillSources(skill)
      },
      ...(packageHash ? { packageHash } : {}),
      package: readSkillPackage(skills, skill.slug)
    };
  };

  const mcpResource = (server: McpServerRecord): Record<string, unknown> => {
    return {
      resourceId: `mcp:${server.name}`,
      kind: 'mcp',
      name: server.name,
      description: mcpDescription(server),
      archived: server.archived === true,
      revision: server.revision ?? 1,
      configuration: {},
      package: server
    };
  };

  const publishResources = (): void => {
    options.uiEvents?.publish('catalog.changed', { resource: 'resources' });
  };

  const assertMcpHostActionAllowed = (request: FastifyRequest): void => {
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
  };

  return {
    name: 'resources',

    register(app: FastifyInstance): void {
      app.get('/api/resources', async (request) => {
        const includeArchived = parseIncludeArchived(request.query);
        const skillResources = skills.listSkills().map((skill) => skillResource(skill));
        const mcpResources = (await mcps.listServers()).map((server) => mcpResource(server));
        const all = [...skillResources, ...mcpResources];
        return wrapUiData(
          includeArchived ? all : all.filter((resource) => resource.archived !== true)
        );
      });

      app.post('/api/resources', async (request) => {
        const body = asRecord(request.body);
        const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (name.length === 0) throw badRequest('name must be a non-empty string');
        const description = typeof body.description === 'string' ? body.description.trim() : '';
        const configuration =
          typeof body.configuration === 'object' &&
          body.configuration !== null &&
          !Array.isArray(body.configuration)
            ? (body.configuration as Record<string, unknown>)
            : {};
        const sources = Array.isArray(configuration.sources)
          ? configuration.sources.filter((entry): entry is string => typeof entry === 'string')
          : [];
        if (kind === 'skill') {
          const skillDescriptionText = description || name;
          const markdown = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(skillDescriptionText)}\n---\n${typeof body.content === 'string' ? `\n${body.content}` : ''}`;
          const files: Record<string, string | Uint8Array> = { 'SKILL.md': markdown };
          if (
            typeof body.package === 'object' &&
            body.package !== null &&
            !Array.isArray(body.package)
          ) {
            const rawFiles = (body.package as Record<string, unknown>).files;
            if (Array.isArray(rawFiles) && rawFiles.length > 0) {
              delete files['SKILL.md'];
              for (const entry of rawFiles) {
                if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
                  throw badRequest('package.files entries must be objects');
                }
                const file = entry as Record<string, unknown>;
                if (typeof file.path !== 'string' || file.path.trim().length === 0) {
                  throw badRequest('package file path must be a non-empty string');
                }
                if (typeof file.content !== 'string') {
                  throw badRequest('package file content must be a string');
                }
                files[file.path.trim()] =
                  file.encoding === 'base64'
                    ? Buffer.from(file.content, 'base64')
                    : file.content;
              }
            }
          }
          const skill = skills.upsertSkill({
            ...(typeof body.slug === 'string' && body.slug.trim().length > 0
              ? { slug: body.slug.trim() }
              : {}),
            files,
            metadata: {
              description: skillDescriptionText,
              sources
            }
          });
          publishResources();
          return wrapUiData(skillResource(skill));
        }
        if (kind === 'mcp') {
          assertMcpHostActionAllowed(request);
          const configInitial =
            typeof configuration.definition === 'object' && configuration.definition !== null
              ? configuration.definition
              : typeof configuration.package === 'object' && configuration.package !== null
                ? configuration.package
                : configuration.command !== undefined || configuration.url !== undefined
                  ? configuration
                  : undefined;
          const initial =
            body.package !== undefined
              ? normalizeMcpPackage(name, body.package)
              : body.definition !== undefined
                ? normalizeMcpPackage(name, body.definition)
                : typeof body.url === 'string'
                  ? normalizeMcpPackage(name, { url: body.url, transport: 'http' })
                  : typeof body.command === 'string'
                    ? normalizeMcpPackage(name, body)
                    : configInitial !== undefined
                      ? normalizeMcpPackage(name, configInitial)
                      : ({
                          name,
                          ...(description ? { description } : {}),
                          transport: 'stdio',
                          command: 'npx'
                        } satisfies McpServerRecord);
          const metaDescription =
            description ||
            initial.description ||
            (initial.transport === 'http' ? initial.url : initial.command);
          const server = await mcps.upsertServer({
            ...initial,
            metadata: {
              ...(initial.metadata ?? {}),
              description: metaDescription,
              sources
            }
          });
          publishResources();
          return wrapUiData(mcpResource(server));
        }
        throw badRequest('kind must be skill or mcp', 'invalid_resource_kind');
      });

      app.get('/api/resources/:resourceId/package', async (request) => {
        const params = (request.params ?? {}) as { resourceId?: string };
        const raw = typeof params.resourceId === 'string' ? params.resourceId : '';
        if (raw.length === 0) throw badRequest('resourceId is required');
        const parsed = parseResourceId(raw);
        if (parsed.kind === 'skill') {
          const skill = skills.getSkill(parsed.id);
          if (!skill) throw notFound(`Skill not found: ${parsed.id}`, 'resource_not_found');
          return wrapUiData(readSkillPackage(skills, skill.slug));
        }
        const server = await mcps.getServer(parsed.id);
        if (!server) throw notFound(`MCP server not found: ${parsed.id}`, 'resource_not_found');
        return wrapUiData(server);
      });

      app.put('/api/resources/:resourceId/package', async (request) => {
        const params = (request.params ?? {}) as { resourceId?: string };
        const raw = typeof params.resourceId === 'string' ? params.resourceId : '';
        if (raw.length === 0) throw badRequest('resourceId is required');
        const parsed = parseResourceId(raw);
        const body = asRecord(request.body);
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        if (body.package === undefined) throw badRequest('package is required');
        if (parsed.kind === 'skill') {
          const skill = skills.getSkill(parsed.id);
          if (!skill) throw notFound(`Skill not found: ${parsed.id}`, 'resource_not_found');
          const currentRevision = skill.revision ?? 1;
          if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
            throw conflict(
              `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
          if (
            typeof body.package !== 'object' ||
            body.package === null ||
            Array.isArray(body.package)
          ) {
            throw badRequest('package must be an object');
          }
          const pkg = body.package as Record<string, unknown>;
          if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
            throw badRequest('package.files must be a non-empty array');
          }
          const files: Record<string, string | Uint8Array> = {};
          for (const entry of pkg.files) {
            if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
              throw badRequest('package.files entries must be objects');
            }
            const file = entry as Record<string, unknown>;
            if (typeof file.path !== 'string' || file.path.trim().length === 0) {
              throw badRequest('package file path must be a non-empty string');
            }
            if (typeof file.content !== 'string') {
              throw badRequest('package file content must be a string');
            }
            const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
            files[file.path.trim()] =
              encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content;
          }
          const updated = (() => {
            try {
              return skills.upsertSkill(
                {
                  slug: skill.slug,
                  files,
                  ...(skill.metadata !== undefined ? { metadata: { ...skill.metadata } } : {})
                },
                expectedRevision !== undefined ? { expectedRevision } : undefined
              );
            } catch (error) {
              return mapRevisionConflict(error);
            }
          })();
          publishResources();
          return wrapUiData(skillResource(updated));
        }
        assertMcpHostActionAllowed(request);
        const existing = await mcps.getServer(parsed.id);
        if (!existing) throw notFound(`MCP server not found: ${parsed.id}`, 'resource_not_found');
        const currentRevision = existing.revision ?? 1;
        if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
          throw conflict(
            `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
            'revision_conflict'
          );
        }
        const record = normalizeMcpPackage(parsed.id, body.package);
        const existingMeta = existing.metadata ?? {};
        const customDescription =
          typeof existingMeta.description === 'string' && existingMeta.description.length > 0
            ? existingMeta.description
            : '';
        const fallbackDescription =
          existing.description ||
          record.description ||
          (record.transport === 'http' ? record.url : record.command);
        const updated = await (async (): Promise<McpServerRecord> => {
          try {
            return await mcps.upsertServer(
              {
                ...record,
                ...(record.description === undefined && existing.description !== undefined
                  ? { description: existing.description }
                  : {}),
                metadata: {
                  ...existingMeta,
                  description: customDescription || fallbackDescription,
                  sources: Array.isArray(existingMeta.sources)
                    ? existingMeta.sources.filter(
                        (entry): entry is string => typeof entry === 'string'
                      )
                    : []
                }
              },
              expectedRevision !== undefined ? { expectedRevision } : undefined
            );
          } catch (error) {
            return mapRevisionConflict(error);
          }
        })();
        publishResources();
        return wrapUiData(mcpResource(updated));
      });

      for (const action of ['archive', 'unarchive'] as const) {
        app.post(`/api/resources/:resourceId/${action}`, async (request) => {
          const params = (request.params ?? {}) as { resourceId?: string };
          const raw = typeof params.resourceId === 'string' ? params.resourceId : '';
          if (raw.length === 0) throw badRequest('resourceId is required');
          const parsed = parseResourceId(raw);
          const body = optionalRecord(request.body);
          const expectedRevision = parseExpectedRevision(body.expectedRevision);
          if (parsed.kind === 'skill') {
            const skill = skills.getSkill(parsed.id);
            if (!skill) throw notFound(`Skill not found: ${parsed.id}`, 'resource_not_found');
            const currentRevision = skill.revision ?? 1;
            if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
              throw conflict(
                `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
                'revision_conflict'
              );
            }
            const updated = (() => {
              try {
                return skills.setArchived(
                  skill.slug,
                  action === 'archive',
                  expectedRevision !== undefined ? { expectedRevision } : undefined
                );
              } catch (error) {
                return mapRevisionConflict(error);
              }
            })();
            publishResources();
            return wrapUiData(skillResource(updated));
          }
          assertMcpHostActionAllowed(request);
          const server = await mcps.getServer(parsed.id);
          if (!server) throw notFound(`MCP server not found: ${parsed.id}`, 'resource_not_found');
          const currentRevision = server.revision ?? 1;
          if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
            throw conflict(
              `Resource revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
          const updated = await (async (): Promise<McpServerRecord> => {
            try {
              return await mcps.setArchived(
                server.name,
                action === 'archive',
                expectedRevision !== undefined ? { expectedRevision } : undefined
              );
            } catch (error) {
              return mapRevisionConflict(error);
            }
          })();
          publishResources();
          return wrapUiData(mcpResource(updated));
        });
      }

      app.delete('/api/resources/:resourceId', async (request) => {
        const params = (request.params ?? {}) as { resourceId?: string };
        const raw = typeof params.resourceId === 'string' ? params.resourceId : '';
        if (raw.length === 0) throw badRequest('resourceId is required');
        const parsed = parseResourceId(raw);
        if (parsed.kind === 'skill') {
          const skill = skills.getSkill(parsed.id);
          if (!skill) throw notFound(`Skill not found: ${parsed.id}`, 'resource_not_found');
          const resourceId = `skill:${skill.slug}`;
          skills.removeSkill(skill.slug);
          publishResources();
          return wrapUiData({ deleted: true, resourceId });
        }
        assertMcpHostActionAllowed(request);
        const server = await mcps.getServer(parsed.id);
        if (!server) throw notFound(`MCP server not found: ${parsed.id}`, 'resource_not_found');
        const resourceId = `mcp:${server.name}`;
        await mcps.removeServer(server.name);
        publishResources();
        return wrapUiData({ deleted: true, resourceId });
      });
    }
  };
}

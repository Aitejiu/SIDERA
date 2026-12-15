import type { FastifyInstance } from 'fastify';

import {
  CatalogModuleError,
  type CatalogModule,
  type ResourceSummary
} from '@sidera/catalog';
import {
  formatMcpServersJson,
  parseMcpServersJson,
  probeMcpServer,
  validateMcpDefinition,
  type McpDefinition,
  type ValidatedMcpDefinition
} from '@sidera/runtime';

import { localRequestBoundaryError } from '../config.js';
import {
  discoverHostMcpServers,
  toDiscoveredHostMcpDto,
  type DiscoveredHostMcpEntry,
  type HostMcpDiscoveryOptions
} from '../host-mcp-discovery.js';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CatalogModuleError('invalid_request', 'Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function assertKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) {
      throw new CatalogModuleError('invalid_request', `Request contains unknown field '${key}'.`);
    }
  }
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CatalogModuleError('invalid_request', `'${field}' must be a non-empty string.`);
  }
  return value;
}

function timeoutValue(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 500 || value > 30_000) {
    throw new CatalogModuleError(
      'invalid_request',
      "'timeoutMs' must be an integer between 500 and 30000."
    );
  }
  return value;
}

function validatedMcpDefinition(value: unknown): ValidatedMcpDefinition {
  try {
    return validateMcpDefinition(value);
  } catch {
    throw new CatalogModuleError(
      'invalid_request',
      'The MCP definition is invalid.',
      'invalid_mcp_definition'
    );
  }
}

export interface RegisterMcpProbeRoutesOptions {
  readonly hostMcpDiscovery?: HostMcpDiscoveryOptions;
}

function findExistingMcpResource(
  resources: readonly ResourceSummary[],
  entry: DiscoveredHostMcpEntry
): ResourceSummary | undefined {
  return resources.find(
    (resource) =>
      resource.kind === 'mcp' &&
      !resource.archived &&
      (resource.configuration.hostMcpKey === entry.key || resource.name === entry.name)
  );
}

function buildImportedMcpDescription(entry: DiscoveredHostMcpEntry): string {
  const notes: string[] = [];
  if (entry.envKeys.length > 0) {
    notes.push(`需补充环境变量: ${entry.envKeys.join(', ')}`);
  }
  if (entry.headerKeys.length > 0) {
    notes.push(`需补充请求头: ${entry.headerKeys.join(', ')}`);
  }
  return notes.length === 0 ? `从 ${entry.source} 导入` : `从 ${entry.source} 导入 · ${notes.join(' · ')}`;
}

export function registerMcpProbeRoutes(
  app: FastifyInstance,
  catalog: CatalogModule,
  options?: RegisterMcpProbeRoutesOptions
): void {
  app.get('/api/mcp/host-discovered', async (request, reply) => {
    const boundary = localRequestBoundaryError({
      hostname: request.hostname,
      origin: request.headers.origin,
      remoteAddress: request.raw.socket.remoteAddress
    });
    if (boundary !== null) {
      return reply.code(403).send({ error: boundary.code, message: boundary.message });
    }
    reply.header('cache-control', 'no-store');
    const discovered = discoverHostMcpServers(options?.hostMcpDiscovery);
    const resources = await catalog.service.listResources({ includeArchived: false });
    return {
      data: discovered.map((entry) =>
        toDiscoveredHostMcpDto(entry, findExistingMcpResource(resources, entry)?.resourceId)
      )
    };
  });

  app.post('/api/mcp/import-host', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['keys']);
    const rawKeys = body.keys;
    if (!Array.isArray(rawKeys) || rawKeys.length < 1 || rawKeys.length > 500) {
      throw new CatalogModuleError('invalid_request', "'keys' must contain 1-500 non-empty keys.");
    }
    const keys: string[] = [];
    for (const raw of rawKeys) {
      const key = stringValue(raw, 'keys[]');
      if (!keys.includes(key)) keys.push(key);
    }

    const discovered = discoverHostMcpServers(options?.hostMcpDiscovery);
    const byKey = new Map(discovered.map((entry) => [entry.key, entry] as const));
    const selected: Array<DiscoveredHostMcpEntry & { readonly definition: McpDefinition }> = [];
    for (const key of keys) {
      const entry = byKey.get(key);
      if (entry === undefined) {
        throw new CatalogModuleError('invalid_request', `Host MCP server '${key}' was not found.`);
      }
      if (!entry.importable || entry.definition === undefined) {
        throw new CatalogModuleError(
          'invalid_request',
          `Host MCP server '${entry.name}' cannot be imported (${entry.skipReason ?? 'invalid'}).`
        );
      }
      selected.push(entry as DiscoveredHostMcpEntry & { readonly definition: McpDefinition });
    }

    const resources = [...(await catalog.service.listResources({ includeArchived: false }))];
    const imported: ResourceSummary[] = [];
    const counts = { created: 0, alreadyImported: 0 };

    for (const entry of selected) {
      const existing = findExistingMcpResource(resources, entry);
      if (existing !== undefined) {
        const current = await catalog.service.getResource({ resourceId: existing.resourceId });
        counts.alreadyImported += 1;
        imported.push(current);
        continue;
      }
      const validated = validatedMcpDefinition(entry.definition);
      const created = await catalog.service.createResource({
        kind: 'mcp',
        name: entry.name,
        description: buildImportedMcpDescription(entry),
        ownership: { kind: 'shared' },
        configuration: {
          importedFromHost: true,
          source: entry.source,
          hostMcpKey: entry.key,
          ...(entry.envKeys.length > 0 ? { envKeys: entry.envKeys } : {}),
          ...(entry.headerKeys.length > 0 ? { headerKeys: entry.headerKeys } : {})
        }
      });
      const saved = await catalog.service.saveResourcePackage(
        created.resourceId,
        created.revision,
        { actor: 'local-owner', action: 'manage' },
        validated.definition
      );
      resources.push(saved);
      counts.created += 1;
      imported.push(saved);
    }

    return {
      data: {
        imported,
        counts
      }
    };
  });
  app.post('/api/mcp/parse-json', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['json', 'fallbackName']);
    const rawJson = stringValue(body.json, 'json');
    if (rawJson.length > 131_072) {
      throw new CatalogModuleError('invalid_request', "'json' must not exceed 131072 characters.");
    }
    const fallbackName =
      body.fallbackName === undefined ? undefined : stringValue(body.fallbackName, 'fallbackName');
    const entries = parseMcpServersJson(rawJson, {
      ...(fallbackName === undefined ? {} : { fallbackName })
    });
    return {
      data: {
        servers: entries.map((entry) => ({
          name: entry.name,
          definition: entry.definition,
          formattedJson: formatMcpServersJson([entry])
        }))
      }
    };
  });

  app.post('/api/mcp/format-json', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['servers']);
    if (!Array.isArray(body.servers) || body.servers.length === 0 || body.servers.length > 100) {
      throw new CatalogModuleError('invalid_request', "'servers' must contain 1-100 servers.");
    }
    const entries = body.servers.map((raw, index) => {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new CatalogModuleError('invalid_request', `'servers[${index}]' must be an object.`);
      }
      const record = raw as Record<string, unknown>;
      assertKeys(record, ['name', 'definition']);
      return {
        name: stringValue(record.name, `servers[${index}].name`),
        definition: validatedMcpDefinition(record.definition).definition
      };
    });
    return {
      data: {
        json: formatMcpServersJson(entries)
      }
    };
  });

  app.post('/api/mcp/probe', async (request, reply) => {
    const body = bodyObject(request.body);
    const hasResource = Object.prototype.hasOwnProperty.call(body, 'resourceId');
    const hasDefinition = Object.prototype.hasOwnProperty.call(body, 'definition');
    if (hasResource === hasDefinition) {
      throw new CatalogModuleError(
        'invalid_request',
        "Provide exactly one of 'resourceId' or 'definition'."
      );
    }
    if (hasResource) {
      assertKeys(body, ['resourceId', 'revision', 'timeoutMs']);
    } else {
      assertKeys(body, ['definition', 'timeoutMs']);
    }
    const timeoutMs = timeoutValue(body.timeoutMs);

    let definition: McpDefinition;
    let resourceRef: { readonly resourceId: string; readonly revision: number } | undefined;
    let declaredCredentialIds: readonly string[];
    if (hasResource) {
      if (body.revision !== undefined) {
        if (
          typeof body.revision !== 'number' ||
          !Number.isInteger(body.revision) ||
          body.revision < 1
        ) {
          throw new CatalogModuleError('invalid_request', "'revision' must be a positive integer.");
        }
      }
      const summary = await catalog.service.getResource({
        resourceId: stringValue(body.resourceId, 'resourceId'),
        ...(body.revision === undefined ? {} : { revision: body.revision })
      });
      if (summary.kind !== 'mcp') {
        throw new CatalogModuleError('invalid_request', 'The resource is not an MCP definition.');
      }
      const read = await catalog.service.readResourcePackage(
        { resourceId: summary.resourceId, revision: summary.revision },
        {
          actor: 'local-owner',
          action: 'manage',
          ...(summary.ownership?.kind === 'role'
            ? { roleId: summary.ownership.roleId }
            : {})
        }
      );
      if (!('definition' in read)) {
        throw new CatalogModuleError('invalid_request', 'The resource is not an MCP definition.');
      }
      definition = read.definition;
      declaredCredentialIds = read.credentialIds;
      resourceRef = { resourceId: summary.resourceId, revision: summary.revision };
    } else {
      const validated = validatedMcpDefinition(body.definition);
      definition = validated.definition;
      declaredCredentialIds = validated.credentialIds;
    }

    const secrets = new Map<string, string>();
    for (const credentialId of declaredCredentialIds) {
      const secret = await catalog.secrets.read(
        {
          actor: 'local-owner',
          purpose: 'mcp-probe',
          ...(resourceRef === undefined ? {} : { resourceRef })
        },
        { credentialId }
      );
      secrets.set(credentialId, secret);
    }

    const controller = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded) {
        controller.abort();
      }
    };
    reply.raw.once('close', onClose);
    if (reply.raw.destroyed && !reply.raw.writableEnded) {
      controller.abort();
    }
    try {
      const result = await probeMcpServer({
        definition,
        secrets,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        signal: controller.signal
      });
      return { data: result };
    } finally {
      reply.raw.removeListener('close', onClose);
    }
  });
}

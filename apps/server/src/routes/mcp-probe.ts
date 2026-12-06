import type { FastifyInstance } from 'fastify';

import {
  CatalogModuleError,
  type CatalogModule
} from '@workbench/catalog';
import {
  formatMcpServersJson,
  parseMcpServersJson,
  probeMcpServer,
  validateMcpDefinition,
  type McpDefinition,
  type ValidatedMcpDefinition
} from '@workbench/runtime';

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

export function registerMcpProbeRoutes(app: FastifyInstance, catalog: CatalogModule): void {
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

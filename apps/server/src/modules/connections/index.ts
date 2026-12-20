import type { FastifyInstance } from 'fastify';
import type {
  McpRegistry,
  McpServerRecord,
  SecretStorePort
} from '@sidera/agent';
import { asRecord, badRequest, forbidden, optionalRecord } from '../../shared/http-errors.js';

export interface ConnectionsModuleOptions {
  readonly mcps: McpRegistry;
  readonly secretStore: SecretStorePort;
}

export interface ConnectionsModule {
  readonly name: 'connections';
  register(app: FastifyInstance): void;
}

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

export function createConnectionsModule(options: ConnectionsModuleOptions): ConnectionsModule {
  const { mcps, secretStore } = options;

  return {
    name: 'connections',

    register(app: FastifyInstance): void {
      app.get('/api/connections/mcps', async () => ({
        mcps: await mcps.listServers()
      }));

      app.post('/api/connections/mcps', async (request) => {
        const body = asRecord(request.body);
        const server = await mcps.upsertServer(body as unknown as McpServerRecord);
        return { server };
      });

      app.put('/api/connections/mcps/:name', async (request) => {
        const params = (request.params ?? {}) as { name?: string };
        const name = typeof params.name === 'string' ? params.name.trim() : '';
        if (name.length === 0) throw badRequest('name is required');
        const body = asRecord(request.body);
        if (body.name !== undefined && body.name !== name) {
          throw badRequest('Server name must match the route parameter');
        }
        const server = await mcps.upsertServer({
          ...body,
          name
        } as unknown as McpServerRecord);
        return { server };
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
        const discovered =
          sources.length > 0
            ? await mcps.discoverHostMcpServers({ sources })
            : homeDir !== undefined
              ? await mcps.discoverHostMcpServers({ homeDir })
              : await mcps.discoverHostMcpServers();
        return { mcps: discovered };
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

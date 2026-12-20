import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { RuntimeMcpServerConfig } from '../contracts/index.js';

export interface LocalMcpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface LocalMcpToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface LocalHttpMcpServerOptions {
  readonly name: string;
  readonly version?: string;
  readonly tools: readonly LocalMcpToolDefinition[];
  readonly callTool: (
    name: string,
    args: Readonly<Record<string, unknown>>,
    context: { readonly requestId?: string | number }
  ) => LocalMcpToolResult | Promise<LocalMcpToolResult>;
}

export interface LocalHttpMcpServer {
  readonly name: string;
  readonly url: string;
  readonly token: string;
  toMcpServerConfig(): RuntimeMcpServerConfig;
  close(): Promise<void>;
}

function jsonResponse(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Readonly<Record<string, string>> = {}
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    ...extraHeaders
  });
  res.end(body);
}

export async function startLocalHttpMcpServer(
  options: LocalHttpMcpServerOptions
): Promise<LocalHttpMcpServer> {
  const token = randomBytes(24).toString('hex');
  const sessionId = randomBytes(8).toString('hex');
  const version = options.version ?? '0.2.0';
  const toolNames = new Set(options.tools.map((tool) => tool.name));
  let closed = false;

  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      jsonResponse(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      jsonResponse(res, 405, { error: 'Method Not Allowed' });
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      jsonResponse(res, 401, { error: 'Unauthorized' });
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes <= 4 * 1024 * 1024) chunks.push(chunk);
    });
    req.on('error', () => {
      if (!res.headersSent) jsonResponse(res, 400, { error: 'Bad Request' });
    });
    req.on('end', () => {
      if (totalBytes > 4 * 1024 * 1024) {
        jsonResponse(res, 413, { error: 'Payload Too Large' });
        return;
      }
      let message: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('JSON-RPC body must be an object');
        }
        message = parsed as Record<string, unknown>;
      } catch {
        jsonResponse(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' }
        });
        return;
      }

      const id = message.id;
      if (id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const method = typeof message.method === 'string' ? message.method : '';
      if (method === 'initialize') {
        jsonResponse(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: options.name, version }
            }
          },
          { 'mcp-session-id': sessionId }
        );
        return;
      }
      if (method === 'tools/list') {
        jsonResponse(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            tools: options.tools.map((tool) => ({
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              inputSchema: tool.inputSchema
            }))
          }
        });
        return;
      }
      if (method === 'ping') {
        jsonResponse(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/call') {
        const params =
          typeof message.params === 'object' && message.params !== null
            ? (message.params as Record<string, unknown>)
            : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const args =
          typeof params.arguments === 'object' &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        if (!toolNames.has(name)) {
          jsonResponse(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Unknown tool: ${name}` }],
              isError: true
            }
          });
          return;
        }
        void Promise.resolve()
          .then(() => options.callTool(name, args, { requestId: id as string | number }))
          .then((toolResult) => {
            if (closed || res.writableEnded || res.destroyed) return;
            jsonResponse(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: toolResult.text }],
                ...(toolResult.isError ? { isError: true } : {})
              }
            });
          })
          .catch((err) => {
            if (closed || res.writableEnded || res.destroyed) return;
            const messageText = err instanceof Error ? err.message : String(err);
            jsonResponse(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: messageText }],
                isError: true
              }
            });
          });
        return;
      }
      jsonResponse(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Local MCP HTTP server did not expose a TCP port');
  }
  const url = `http://127.0.0.1:${address.port}/mcp`;

  return {
    name: options.name,
    url,
    token,
    toMcpServerConfig(): RuntimeMcpServerConfig {
      return {
        name: options.name,
        transport: 'http',
        url,
        headers: { Authorization: `Bearer ${token}` }
      };
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  };
}

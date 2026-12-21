import {
  RuntimeMountError,
  type MountCanvas,
  type MountContext,
  type MountModule,
  type RuntimeMcpServerConfig
} from '../../contracts/index.js';
import { createBridgedMcpServer } from './bridge.js';
import { ensureStdioSocketRelayScript } from './stdio-socket-relay.js';

const RESERVED_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

function hasEntries(record: Readonly<Record<string, string>> | undefined): boolean {
  return record !== undefined && Object.keys(record).length > 0;
}

function validateServerName(name: string, seenNames: Set<string>): void {
  if (
    typeof name !== 'string' ||
    name.trim().length === 0 ||
    name.includes('\0')
  ) {
    throw new RuntimeMountError('MCP server "name" must be a non-empty string without NUL bytes');
  }
  if (RESERVED_SERVER_NAMES.has(name)) {
    throw new RuntimeMountError(`MCP server name "${name}" is reserved`);
  }
  if (seenNames.has(name)) {
    throw new RuntimeMountError(`Duplicate MCP server name: "${name}"`);
  }
  seenNames.add(name);
}

function validateServerConfig(server: RuntimeMcpServerConfig): void {
  if (server.transport === 'stdio') {
    if (!server.command || server.command.trim().length === 0 || server.command.includes('\0')) {
      throw new RuntimeMountError(`MCP stdio server "${server.name}" requires a non-empty command`);
    }
    return;
  }
  try {
    new URL(server.url);
  } catch (err) {
    throw new RuntimeMountError(
      `MCP http server "${server.name}" has an invalid url: "${server.url}"`,
      { cause: err }
    );
  }
}

function registerServerSecrets(
  server: RuntimeMcpServerConfig,
  builder: MountCanvas
): void {
  const values = server.transport === 'stdio' ? server.env : server.headers;
  if (!values) return;
  for (const value of Object.values(values)) {
    builder.addSecretForRedaction(value);
  }
}

function stripCredentialFields(
  server: RuntimeMcpServerConfig
): RuntimeMcpServerConfig {
  if (server.transport === 'stdio') {
    return {
      name: server.name,
      transport: 'stdio',
      command: server.command,
      ...(server.args !== undefined ? { args: server.args } : {})
    };
  }
  return {
    name: server.name,
    transport: 'http',
    url: server.url
  };
}

export const mcpMountModule: MountModule = {
  name: 'mcp-mount',
  order: 40,
  async apply(ctx: MountContext, builder: MountCanvas): Promise<void> {
    const servers = ctx.options.mcp?.servers ?? [];
    if (servers.length === 0) return;

    const seenNames = new Set<string>();
    for (const server of servers) {
      validateServerName(server.name, seenNames);
      validateServerConfig(server);
    }

    const requiresBridge = ctx.harness.mcp?.requiresCredentialFreeBridge === true;
    let relayScriptPath: string | null = null;

    for (const server of servers) {
      registerServerSecrets(server, builder);

      if (!requiresBridge) {
        builder.addMcpServer(server);
        continue;
      }

      const carriesCredential = hasEntries(
        server.transport === 'stdio' ? server.env : server.headers
      );
      if (!carriesCredential) {
        builder.addMcpServer(stripCredentialFields(server));
        continue;
      }

      if (relayScriptPath === null) {
        relayScriptPath = ensureStdioSocketRelayScript(ctx.profileDir);
      }
      const bridge = await createBridgedMcpServer(ctx, server);
      builder.addMcpServer({
        name: server.name,
        transport: 'stdio',
        command: process.execPath,
        args: [relayScriptPath, bridge.socketPath]
      });
      builder.addDisposer(() => bridge.dispose());
    }
  }
};

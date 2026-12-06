import { RuntimeModuleError } from './errors.js';
import {
  validateMcpDefinition,
  type McpDefinition,
  type McpValue
} from './resource-content.js';

export interface ParsedMcpServerEntry {
  readonly name: string;
  readonly definition: McpDefinition;
}

function invalid(message: string): never {
  throw new RuntimeModuleError('runtime_unavailable', message, 'invalid_mcp_json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valueFrom(raw: unknown, field: string): McpValue {
  if (typeof raw === 'string') {
    if (/\{(?:env|file):/i.test(raw)) {
      invalid(`${field} must not use native interpolation`);
    }
    return { kind: 'literal', value: raw };
  }
  if (!isRecord(raw)) invalid(`${field} must be a string or a secret reference`);
  const secret =
    typeof raw.$secret === 'string'
      ? raw.$secret
      : raw.kind === 'secret' && typeof raw.credentialId === 'string'
        ? raw.credentialId
        : undefined;
  if (secret === undefined) invalid(`${field} must be a string or a secret reference`);
  return { kind: 'secret', credentialId: secret };
}

function mapValues(raw: unknown, field: string): Readonly<Record<string, McpValue>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) invalid(`${field} must be an object`);
  const result: Record<string, McpValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    result[key] = valueFrom(value, `${field}.${key}`);
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function commandTokens(entry: Record<string, unknown>): string[] {
  const command = entry.command;
  const args = entry.args;
  if (Array.isArray(command)) {
    if (!command.every((part) => typeof part === 'string')) {
      invalid('command array must contain strings');
    }
    return [...command];
  }
  if (typeof command === 'string' && command.trim() !== '') {
    const tokens = [command];
    if (args !== undefined) {
      if (!Array.isArray(args) || !args.every((part) => typeof part === 'string')) {
        invalid('args must be a string array');
      }
      tokens.push(...args);
    }
    return tokens;
  }
  invalid('stdio MCP entry requires command');
}

function definitionFromEntry(entry: Record<string, unknown>, enabled: boolean): McpDefinition {
  const type = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
  const hasCommand = entry.command !== undefined || type === 'stdio' || type === 'local';
  const hasUrl = entry.url !== undefined;
  if (hasCommand && !hasUrl) {
    const command = commandTokens(entry);
    const cwd = entry.cwd;
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.startsWith('/'))) {
      invalid('cwd must be an absolute path');
    }
    const environment = mapValues(entry.env ?? entry.environment, 'environment');
    return {
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled,
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(environment === undefined ? {} : { environment })
    };
  }
  if (hasUrl || type === 'http' || type === 'remote' || type === 'streamable-http' || type === 'sse') {
    if (typeof entry.url !== 'string' || entry.url.trim() === '') {
      invalid('http MCP entry requires url');
    }
    const headers = mapValues(entry.headers, 'headers');
    return {
      format: 'workbench-mcp-v1',
      transport: 'http',
      enabled,
      url: entry.url,
      ...(headers === undefined ? {} : { headers })
    };
  }
  invalid('MCP entry must be a stdio command or an http url');
}

function entryFromConfig(
  name: string,
  config: unknown
): {
  readonly name: string;
  readonly definition: McpDefinition;
} {
  if (!isRecord(config)) invalid(`MCP server '${name}' must be an object`);
  const enabled = config.enabled !== false && config.disabled !== true;
  try {
    const validated = validateMcpDefinition(definitionFromEntry(config, enabled));
    return { name, definition: validated.definition };
  } catch {
    invalid(`MCP server '${name}' is invalid`);
  }
}

function entriesFromRecord(
  record: Record<string, unknown>,
  container: string
): ParsedMcpServerEntry[] {
  const result: ParsedMcpServerEntry[] = [];
  for (const [name, config] of Object.entries(record)) {
    result.push(entryFromConfig(name, config));
  }
  if (result.length === 0 && container !== '') {
    invalid(`${container} must contain at least one MCP server`);
  }
  return result;
}

export function parseMcpServersJson(
  rawJson: string,
  options: { readonly fallbackName?: string } = {}
): readonly ParsedMcpServerEntry[] {
  if (typeof rawJson !== 'string' || rawJson.trim() === '') {
    invalid('MCP JSON must be a non-empty string');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    invalid('MCP JSON is not valid JSON');
  }
  if (!isRecord(parsed)) invalid('MCP JSON must be an object');

  const entries: ParsedMcpServerEntry[] = [];
  const seen = new Set<string>();
  for (const container of ['mcpServers', 'mcp'] as const) {
    const value = parsed[container];
    if (!isRecord(value)) continue;
    for (const entry of entriesFromRecord(value, container)) {
      if (seen.has(entry.name)) continue;
      seen.add(entry.name);
      entries.push(entry);
    }
  }
  if (entries.length > 0) return entries;

  if (parsed.command !== undefined || parsed.url !== undefined) {
    const name = options.fallbackName?.trim() || 'mcp-server';
    return [entryFromConfig(name, parsed)];
  }

  const topLevel = Object.entries(parsed);
  if (
    topLevel.length > 0 &&
    topLevel.every(
      ([, value]) => isRecord(value) && (value.command !== undefined || value.url !== undefined)
    )
  ) {
    return topLevel.map(([name, value]) => entryFromConfig(name, value));
  }
  invalid('MCP JSON has no mcpServers, mcp, server config or top-level server mapping');
}

function formatValue(value: McpValue): string | { $secret: string } {
  return value.kind === 'literal' ? value.value : { $secret: value.credentialId };
}

function formatRecord(
  values: Readonly<Record<string, McpValue>> | undefined
): Record<string, unknown> | undefined {
  if (values === undefined || Object.keys(values).length === 0) return undefined;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, formatValue(value)])
  );
}

export function formatMcpServersJson(
  entries: ReadonlyArray<{ readonly name: string; readonly definition: McpDefinition }>
): string {
  const servers: Record<string, unknown> = {};
  for (const entry of entries) {
    const definition = entry.definition;
    if (definition.transport === 'stdio') {
      servers[entry.name] = {
        command: definition.command[0],
        args: definition.command.slice(1),
        ...(definition.cwd === undefined ? {} : { cwd: definition.cwd }),
        ...(definition.environment === undefined
          ? {}
          : { env: formatRecord(definition.environment) }),
        ...(definition.enabled ? {} : { enabled: false })
      };
    } else {
      servers[entry.name] = {
        type: 'http',
        url: definition.url,
        ...(definition.headers === undefined
          ? {}
          : { headers: formatRecord(definition.headers) }),
        ...(definition.enabled ? {} : { enabled: false })
      };
    }
  }
  return JSON.stringify({ mcpServers: servers }, null, 2);
}

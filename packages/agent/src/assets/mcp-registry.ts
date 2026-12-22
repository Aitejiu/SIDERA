import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentNotFoundError,
  AgentRevisionConflictError,
  AgentValidationError,
  type AssetListOptions,
  type AssetMutationOptions,
  type DiscoverHostMcpOptions,
  type DiscoveredHostMcp,
  type McpProbeResult,
  type McpRegistry,
  type McpRegistryProbeOptions,
  type McpServerRecord,
  type McpTransportKind,
  type McpValue,
  type RuntimeMcpServerConfig,
  type SecretStorePort
} from '../contracts/index.js';
import { probeMcpServer } from './mcp-probe.js';

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_KEY_REGEX =
  /token|api[_-]?key|secret|authorization|password|passwd|credential|cookie|bearer|private[_-]?key/i;

function atomicWrite0600(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

function assertServerName(name: string): void {
  if (typeof name !== 'string' || name.trim().length === 0 || name.includes('\0')) {
    throw new AgentValidationError('MCP server name must be a non-empty string without NUL bytes');
  }
}

function validateMcpValue(value: unknown, label: string): McpValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentValidationError(`Invalid MCP value for ${label}`);
  }
  const record = value as Record<string, unknown>;
  if (record.kind === 'literal' && typeof record.value === 'string') {
    return { kind: 'literal', value: record.value };
  }
  if (
    record.kind === 'secret' &&
    typeof record.secretKey === 'string' &&
    record.secretKey.trim().length > 0
  ) {
    return { kind: 'secret', secretKey: record.secretKey };
  }
  throw new AgentValidationError(
    `MCP value for ${label} must be { kind: "literal", value } or { kind: "secret", secretKey }`
  );
}

function validateValueMap(
  raw: unknown,
  kind: 'env' | 'header'
): Record<string, McpValue> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new AgentValidationError(`MCP ${kind} must be an object map`);
  }
  const out: Record<string, McpValue> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (kind === 'env') {
      if (!ENV_KEY_REGEX.test(key)) {
        throw new AgentValidationError(`Invalid MCP env variable name: ${JSON.stringify(key)}`);
      }
    } else if (!HEADER_NAME_REGEX.test(key)) {
      throw new AgentValidationError(`Invalid MCP header name: ${JSON.stringify(key)}`);
    }
    out[key] = validateMcpValue(value, `${kind}.${key}`);
  }
  return out;
}

function normalizeServerRecord(
  input: McpServerRecord,
  existing?: McpServerRecord | null
): McpServerRecord {
  assertServerName(input.name);
  const now = new Date().toISOString();
  const createdAt = existing?.createdAt ?? input.createdAt ?? now;
  const revision = existing ? (existing.revision ?? 1) + 1 : 1;
  const archived = input.archived ?? existing?.archived ?? false;
  const metadata =
    input.metadata !== undefined
      ? { ...input.metadata }
      : existing?.metadata !== undefined
        ? { ...existing.metadata }
        : undefined;
  const base = {
    name: input.name,
    ...(input.description !== undefined ? { description: input.description } : {}),
    createdAt,
    updatedAt: now,
    archived,
    revision,
    ...(metadata !== undefined ? { metadata } : {})
  };
  if (input.transport === 'stdio') {
    if (!input.command || input.command.trim().length === 0 || input.command.includes('\0')) {
      throw new AgentValidationError(
        `MCP stdio server "${input.name}" requires a non-empty command`
      );
    }
    if (
      input.args !== undefined &&
      (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string'))
    ) {
      throw new AgentValidationError(`MCP stdio server "${input.name}" args must be strings`);
    }
    const env = validateValueMap(input.env, 'env');
    return {
      ...base,
      transport: 'stdio',
      command: input.command,
      ...(input.args !== undefined ? { args: [...input.args] } : {}),
      ...(env !== undefined ? { env } : {})
    };
  }
  if (input.transport === 'http') {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch (err) {
      throw new AgentValidationError(
        `MCP http server "${input.name}" has an invalid url: ${input.url}`,
        { cause: err }
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new AgentValidationError(
        `MCP http server "${input.name}" url must use http:// or https://`
      );
    }
    const headers = validateValueMap(input.headers, 'header');
    return {
      ...base,
      transport: 'http',
      url: input.url,
      ...(headers !== undefined ? { headers } : {})
    };
  }
  throw new AgentValidationError('Unsupported MCP transport');
}

async function resolveMcpValues(
  values: Readonly<Record<string, McpValue>> | undefined,
  secretStore: SecretStorePort | undefined,
  serverName: string,
  collectedSecrets: string[]
): Promise<Record<string, string>> {
  const resolved: Record<string, string> = {};
  if (!values) return resolved;
  for (const [key, value] of Object.entries(values)) {
    if (value.kind === 'literal') {
      resolved[key] = value.value;
    } else {
      if (!secretStore) {
        throw new AgentValidationError(
          `MCP server "${serverName}" references secret "${value.secretKey}" without a secret store`
        );
      }
      const secret = await secretStore.getSecret(value.secretKey);
      if (secret === null || secret === undefined) {
        throw new AgentValidationError(
          `Secret "${value.secretKey}" required by MCP server "${serverName}" was not found`
        );
      }
      resolved[key] = secret;
      collectedSecrets.push(secret);
    }
  }
  return resolved;
}

function stripJsonc(input: string): string {
  let withoutComments = '';
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < input.length) {
        if (input[j] === '\\') {
          j += 2;
          continue;
        }
        if (input[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      withoutComments += input.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    withoutComments += ch;
    i += 1;
  }
  let out = '';
  let k = 0;
  while (k < withoutComments.length) {
    const ch = withoutComments[k]!;
    if (ch === '"') {
      let j = k + 1;
      while (j < withoutComments.length) {
        if (withoutComments[j] === '\\') {
          j += 2;
          continue;
        }
        if (withoutComments[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += withoutComments.slice(k, j);
      k = j;
      continue;
    }
    if (ch === ',') {
      let look = k + 1;
      while (look < withoutComments.length && /\s/.test(withoutComments[look]!)) look += 1;
      if (withoutComments[look] === '}' || withoutComments[look] === ']') {
        k += 1;
        continue;
      }
    }
    out += ch;
    k += 1;
  }
  return out;
}

function splitTomlItems(text: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) items.push(current.trim());
  return items;
}

function parseTomlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTomlItems(inner).map((item) => parseTomlScalar(item));
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (inner.length === 0) return out;
    for (const item of splitTomlItems(inner)) {
      const eq = item.indexOf('=');
      if (eq === -1) continue;
      const key = item.slice(0, eq).trim().replace(/^["']|["']$/g, '');
      out[key] = parseTomlScalar(item.slice(eq + 1).trim());
    }
    return out;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

interface RawMcpEntry {
  readonly sourcePath: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly envKeys?: readonly string[];
  readonly headerNames?: readonly string[];
}

function keysFromRecord(value: unknown): string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>);
}

function sensitiveKeysOf(keys: readonly string[]): string[] {
  return [...new Set(keys.filter((key) => SENSITIVE_KEY_REGEX.test(key)))];
}

function parseGenericMcpServers(
  sourcePath: string,
  rawServers: unknown,
  opencodeStyle = false
): RawMcpEntry[] {
  if (typeof rawServers !== 'object' || rawServers === null || Array.isArray(rawServers)) {
    return [];
  }
  const out: RawMcpEntry[] = [];
  for (const [name, rawEntry] of Object.entries(rawServers as Record<string, unknown>)) {
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : '';
    const commandValue = entry.command;
    let command: string | undefined;
    let args: string[] | undefined;
    if (Array.isArray(commandValue)) {
      const strings = commandValue.filter((item): item is string => typeof item === 'string');
      if (strings.length > 0) {
        command = strings[0];
        if (strings.length > 1) args = strings.slice(1);
      }
    } else if (typeof commandValue === 'string' && commandValue.trim().length > 0) {
      command = commandValue;
      if (Array.isArray(entry.args)) {
        args = entry.args.filter((item): item is string => typeof item === 'string');
      }
    }
    const url = typeof entry.url === 'string' ? entry.url : undefined;
    const envSource =
      entry.env ?? entry.environment ?? entry.env_vars ?? undefined;
    const headerSource = entry.headers ?? entry.http_headers ?? entry.httpHeaders;
    const envKeys = keysFromRecord(envSource);
    const headerNames = keysFromRecord(headerSource);
    const isHttp = Boolean(url) || type === 'remote' || type === 'http' || type === 'sse';
    const isStdio = Boolean(command) || type === 'local' || type === 'stdio';
    if (isHttp && url && (!opencodeStyle || type === 'remote' || type === 'http' || type === 'sse' || !isStdio)) {
      out.push({
        sourcePath,
        name,
        transport: 'http',
        url,
        ...(headerNames.length > 0 ? { headerNames } : {})
      });
      continue;
    }
    if (command) {
      out.push({
        sourcePath,
        name,
        transport: 'stdio',
        command,
        ...(args && args.length > 0 ? { args } : {}),
        ...(envKeys.length > 0 ? { envKeys } : {})
      });
      continue;
    }
    if (url) {
      out.push({
        sourcePath,
        name,
        transport: 'http',
        url,
        ...(headerNames.length > 0 ? { headerNames } : {})
      });
    }
  }
  return out;
}

function parseCodexToml(sourcePath: string, content: string): RawMcpEntry[] {
  const servers = new Map<
    string,
    {
      command?: string;
      args?: string[];
      url?: string;
      envKeys: string[];
      headerNames: string[];
    }
  >();
  let section: string[] = [];
  const ensureServer = (name: string) => {
    let entry = servers.get(name);
    if (!entry) {
      entry = { envKeys: [], headerNames: [] };
      servers.set(name, entry);
    }
    return entry;
  };
  for (const rawLine of content.split(/\r?\n/)) {
    let line = '';
    let quote: string | null = null;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      if (quote) {
        line += ch;
        if (ch === quote && rawLine[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        line += ch;
        continue;
      }
      if (ch === '#') break;
      line += ch;
    }
    line = line.trim();
    if (line.length === 0) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const inner = line.slice(1, -1).trim();
      section = inner
        .split('.')
        .map((part) => part.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
      if (section[0] === 'mcp_servers' && section[1]) {
        ensureServer(section[1]);
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const value = parseTomlScalar(line.slice(eq + 1).trim());
    if (section[0] !== 'mcp_servers' || !section[1]) continue;
    const serverName = section[1];
    const server = ensureServer(serverName);
    const sub = section[2];
    if (!sub) {
      if (key === 'command' && typeof value === 'string') server.command = value;
      else if (key === 'url' && typeof value === 'string') server.url = value;
      else if (key === 'args' && Array.isArray(value)) {
        server.args = value.filter((item): item is string => typeof item === 'string');
      } else if ((key === 'env' || key === 'environment') && typeof value === 'object' && value) {
        server.envKeys.push(...keysFromRecord(value));
      } else if ((key === 'http_headers' || key === 'headers') && typeof value === 'object' && value) {
        server.headerNames.push(...keysFromRecord(value));
      }
    } else if (sub === 'env' || sub === 'environment') {
      server.envKeys.push(key);
    } else if (sub === 'http_headers' || sub === 'headers') {
      server.headerNames.push(key);
    }
  }
  const out: RawMcpEntry[] = [];
  for (const [name, server] of servers) {
    if (server.url) {
      out.push({
        sourcePath,
        name,
        transport: 'http',
        url: server.url,
        ...(server.headerNames.length > 0
          ? { headerNames: [...new Set(server.headerNames)] }
          : {})
      });
    } else if (server.command) {
      out.push({
        sourcePath,
        name,
        transport: 'stdio',
        command: server.command,
        ...(server.args && server.args.length > 0 ? { args: server.args } : {}),
        ...(server.envKeys.length > 0 ? { envKeys: [...new Set(server.envKeys)] } : {})
      });
    }
  }
  return out;
}

function defaultHostMcpSourcePaths(homeDir: string, platform: NodeJS.Platform): string[] {
  const home = path.resolve(homeDir);
  const claudeDesktopPath =
    platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : platform === 'win32'
        ? path.join(home, 'AppData', 'Roaming', 'Claude', 'claude_desktop_config.json')
        : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
  return [
    claudeDesktopPath,
    path.join(home, '.claude.json'),
    path.join(home, '.cursor', 'mcp.json'),
    path.join(home, '.codex', 'config.toml'),
    path.join(home, '.gemini', 'settings.json'),
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.config', 'opencode', 'opencode.jsonc')
  ];
}

function discoverFromFile(sourcePath: string): RawMcpEntry[] {
  let raw: string;
  try {
    const stat = fs.lstatSync(sourcePath);
    if (!stat.isFile()) return [];
    raw = fs.readFileSync(sourcePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw err;
  }
  if (sourcePath.endsWith('.toml')) {
    try {
      return parseCodexToml(sourcePath, raw);
    } catch {
      return [];
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourcePath.endsWith('.jsonc') ? stripJsonc(raw) : raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const root = parsed as Record<string, unknown>;
  const entries: RawMcpEntry[] = [];
  if (root.mcpServers !== undefined) {
    entries.push(...parseGenericMcpServers(sourcePath, root.mcpServers));
  }
  if (root.mcp !== undefined) {
    const mcp = root.mcp as Record<string, unknown>;
    if (mcp && typeof mcp === 'object' && !Array.isArray(mcp)) {
      if (mcp.servers !== undefined) {
        entries.push(...parseGenericMcpServers(sourcePath, mcp.servers, true));
      } else {
        entries.push(...parseGenericMcpServers(sourcePath, mcp, true));
      }
    }
  }
  if (root.projects !== undefined && typeof root.projects === 'object' && root.projects !== null) {
    for (const project of Object.values(root.projects as Record<string, unknown>)) {
      if (typeof project === 'object' && project !== null && !Array.isArray(project)) {
        const projectMcp = (project as Record<string, unknown>).mcpServers;
        if (projectMcp !== undefined) {
          entries.push(...parseGenericMcpServers(sourcePath, projectMcp));
        }
      }
    }
  }
  return entries;
}

export function discoverHostMcpServers(
  options: DiscoverHostMcpOptions = {}
): readonly DiscoveredHostMcp[] {
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const sourcePaths = options.sources ?? defaultHostMcpSourcePaths(homeDir, platform);
  const discovered: DiscoveredHostMcp[] = [];
  for (const sourcePath of sourcePaths) {
    const resolved = path.resolve(sourcePath);
    for (const entry of discoverFromFile(resolved)) {
      const sensitive = sensitiveKeysOf([...(entry.envKeys ?? []), ...(entry.headerNames ?? [])]);
      discovered.push({
        sourcePath: entry.sourcePath,
        name: entry.name,
        transport: entry.transport,
        ...(entry.command !== undefined ? { command: entry.command } : {}),
        ...(entry.args !== undefined ? { args: entry.args } : {}),
        ...(entry.url !== undefined ? { url: entry.url } : {}),
        ...(entry.envKeys !== undefined ? { envKeys: entry.envKeys } : {}),
        ...(entry.headerNames !== undefined ? { headerNames: entry.headerNames } : {}),
        sensitiveKeys: sensitive
      });
    }
  }
  return discovered.sort(
    (a, b) => a.sourcePath.localeCompare(b.sourcePath) || a.name.localeCompare(b.name)
  );
}

interface McpsFile {
  readonly version: 1;
  readonly servers: Record<string, McpServerRecord>;
}

export function createMcpRegistry(dataDir: string): McpRegistry {
  if (!dataDir || dataDir.includes('\0')) {
    throw new AgentValidationError('MCP registry dataDir must be a non-empty path without NUL bytes');
  }
  const rootDir = path.resolve(dataDir);
  const filePath = path.join(rootDir, 'mcps.json');

  const load = (): McpsFile => {
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, servers: {} };
      }
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<McpsFile>;
      return {
        version: 1,
        servers: parsed.servers && typeof parsed.servers === 'object' ? { ...parsed.servers } : {}
      };
    } catch (err) {
      throw new AgentValidationError('Failed to parse mcps.json', { cause: err });
    }
  };

  const save = (data: McpsFile): void => {
    atomicWrite0600(filePath, `${JSON.stringify(data, null, 2)}\n`);
  };

  const registry: McpRegistry = {
    upsertServer(
      server: McpServerRecord,
      options?: AssetMutationOptions
    ): McpServerRecord {
      assertServerName(server.name);
      const data = load();
      const existing = data.servers[server.name] ?? null;
      const existingRevision = existing ? existing.revision ?? 1 : undefined;
      const currentRevision = existingRevision ?? 1;
      if (
        options?.expectedRevision !== undefined &&
        options.expectedRevision !== currentRevision
      ) {
        throw new AgentRevisionConflictError(
          'mcpServer',
          server.name,
          options.expectedRevision,
          currentRevision
        );
      }
      const normalized = normalizeServerRecord(server, existing);
      data.servers[normalized.name] = normalized;
      save(data);
      return normalized;
    },

    getServer(name: string): McpServerRecord | null {
      assertServerName(name);
      const record = load().servers[name];
      return record ?? null;
    },

    listServers(options?: AssetListOptions): readonly McpServerRecord[] {
      const servers = Object.values(load().servers).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      if (options?.includeArchived === false) {
        return servers.filter((server) => server.archived !== true);
      }
      return servers;
    },

    setArchived(
      name: string,
      archived: boolean,
      options?: AssetMutationOptions
    ): McpServerRecord {
      assertServerName(name);
      const data = load();
      const existing = data.servers[name];
      if (!existing) throw new AgentNotFoundError('mcpServer', name);
      const currentRevision = existing.revision ?? 1;
      if (
        options?.expectedRevision !== undefined &&
        options.expectedRevision !== currentRevision
      ) {
        throw new AgentRevisionConflictError(
          'mcpServer',
          name,
          options.expectedRevision,
          currentRevision
        );
      }
      const updated: McpServerRecord = {
        ...existing,
        archived,
        revision: currentRevision + 1,
        updatedAt: new Date().toISOString()
      };
      data.servers[name] = updated;
      save(data);
      return updated;
    },

    removeServer(name: string): boolean {
      assertServerName(name);
      const data = load();
      if (!Object.hasOwn(data.servers, name)) return false;
      delete data.servers[name];
      save(data);
      return true;
    },

    async resolveForMount(
      names: readonly string[],
      secretStore: SecretStorePort
    ): Promise<readonly RuntimeMcpServerConfig[]> {
      const data = load();
      const resolved: RuntimeMcpServerConfig[] = [];
      for (const name of names) {
        const record = data.servers[name];
        if (!record) throw new AgentNotFoundError('mcpServer', name);
        const secrets: string[] = [];
        if (record.transport === 'stdio') {
          const env = await resolveMcpValues(record.env, secretStore, name, secrets);
          resolved.push({
            name: record.name,
            transport: 'stdio',
            command: record.command,
            ...(record.args !== undefined ? { args: [...record.args] } : {}),
            ...(Object.keys(env).length > 0 ? { env } : {})
          });
        } else {
          const headers = await resolveMcpValues(record.headers, secretStore, name, secrets);
          resolved.push({
            name: record.name,
            transport: 'http',
            url: record.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {})
          });
        }
      }
      return resolved;
    },

    async probeServer(
      nameOrDef: string | McpServerRecord,
      options?: McpRegistryProbeOptions
    ): Promise<McpProbeResult> {
      let record: McpServerRecord;
      if (typeof nameOrDef === 'string') {
        const found = await registry.getServer(nameOrDef);
        if (!found) throw new AgentNotFoundError('mcpServer', nameOrDef);
        record = found;
      } else {
        record = nameOrDef;
      }
      const collectedSecrets: string[] = [...(options?.secrets ?? [])];
      if (record.transport === 'stdio') {
        const env = await resolveMcpValues(
          record.env,
          options?.secretStore,
          record.name,
          collectedSecrets
        );
        return probeMcpServer({
          name: record.name,
          transport: 'stdio',
          command: record.command,
          ...(record.args !== undefined ? { args: record.args } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.signal !== undefined ? { signal: options.signal } : {}),
          secrets: collectedSecrets
        });
      }
      const headers = await resolveMcpValues(
        record.headers,
        options?.secretStore,
        record.name,
        collectedSecrets
      );
      return probeMcpServer({
        name: record.name,
        transport: 'http',
        url: record.url,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
        secrets: collectedSecrets
      });
    },

    discoverHostMcpServers(options?: DiscoverHostMcpOptions): readonly DiscoveredHostMcp[] {
      return discoverHostMcpServers(options);
    }
  };

  return registry;
}

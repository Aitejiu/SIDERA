import { createHash } from 'node:crypto';

import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument
} from 'yaml';

export const SKILL_PACKAGE_FORMAT = 'workbench-skill-v1' as const;
export const MCP_DEFINITION_FORMAT = 'workbench-mcp-v1' as const;
export const SKILL_LIMITS = Object.freeze({
  maxFiles: 256,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024,
  maxPathBytes: 512,
  maxPathSegmentBytes: 255,
  maxFrontmatterBytes: 16 * 1024,
  maxYamlDepth: 16,
  maxYamlEvents: 1024
});

export type ResourceEncoding = 'utf8' | 'base64';
export type McpTransport = 'stdio' | 'http';
export type McpValue =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'secret'; readonly credentialId: string };

export interface ResourceSourceFile {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly content: string;
}

export interface SkillPackageInput {
  readonly format: typeof SKILL_PACKAGE_FORMAT;
  readonly files: readonly ResourceSourceFile[];
}

export interface SkillPackageFileManifest {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
}

export interface SkillPackageManifest {
  readonly format: typeof SKILL_PACKAGE_FORMAT;
  readonly root: 'SKILL.md';
  readonly files: readonly SkillPackageFileManifest[];
  readonly totalBytes: number;
  readonly packageHash: string;
}

export interface ValidatedSkillPackageFile extends SkillPackageFileManifest {
  readonly content: string;
  readonly bytes: Uint8Array;
}

export interface ValidatedSkillPackage {
  readonly manifest: SkillPackageManifest;
  readonly files: readonly ValidatedSkillPackageFile[];
}

export interface SkillPackageRead {
  readonly manifest: SkillPackageManifest;
  readonly files: readonly ResourceSourceFile[];
}

export interface McpStdioDefinition {
  readonly format: typeof MCP_DEFINITION_FORMAT;
  readonly transport: 'stdio';
  readonly enabled: boolean;
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, McpValue>>;
}

export interface McpHttpDefinition {
  readonly format: typeof MCP_DEFINITION_FORMAT;
  readonly transport: 'http';
  readonly enabled: boolean;
  readonly url: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
}

export type McpDefinition = McpStdioDefinition | McpHttpDefinition;

export interface ValidatedMcpDefinition {
  readonly definition: McpDefinition;
  readonly digest: string;
  readonly credentialIds: readonly string[];
}

export interface McpDefinitionRead {
  readonly definition: McpDefinition;
  readonly digest: string;
  readonly credentialIds: readonly string[];
}

export type ResourcePackageInput = SkillPackageInput | McpDefinition;
export type ResourcePackageRead = SkillPackageRead | McpDefinitionRead;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SKILL_NAME =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const INTERNAL_ENV = /^(?:WORKBENCH_MCP_SECRET_|WORKBENCH_MCP_SLOT_)/;

const INTERPOLATION = /\{(?:env|file):/i;

function invalid(message: string, field?: string): never {
  throw new Error(`resource_content_invalid:${field ?? 'input'}:${message}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const expected = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) invalid(`unknown field '${key}'`, label);
  }
}
function requiredString(
  record: Record<string, unknown>,
  field: string,
  options: { readonly maxBytes?: number; readonly nonBlank?: boolean } = {}
): string {
  const value = record[field];
  if (typeof value !== 'string' || (options.nonBlank !== false && value.trim() === '')) {
    invalid('expected non-empty string', field);
  }
  if (value.includes('\u0000')) invalid('NUL is not allowed', field);
  if (options.maxBytes !== undefined && Buffer.byteLength(value, 'utf8') > options.maxBytes) {
    invalid('value too large', field);
  }
  return value;
}
function optionalString(
  record: Record<string, unknown>,
  field: string,
  options: { readonly maxBytes?: number } = {}
): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\u0000')) invalid('expected string', field);
  if (options.maxBytes !== undefined && Buffer.byteLength(value, 'utf8') > options.maxBytes) {
    invalid('value too large', field);
  }
  return value;
}
function readEncoding(value: unknown, field: string): ResourceEncoding {
  if (value !== 'utf8' && value !== 'base64') invalid("expected 'utf8' or 'base64'", field);
  return value;
}
function sha256Bytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
function sha256Json(value: unknown): string {
  return sha256Bytes(Buffer.from(canonicalJson(value), 'utf8'));
}

function mediaTypeForPath(path: string, encoding: ResourceEncoding): string {
  if (encoding === 'base64') return 'application/octet-stream';
  if (path === 'SKILL.md' || path.endsWith('.md')) return 'text/markdown';
  if (path.endsWith('.json')) return 'application/json';
  if (path.endsWith('.sh')) return 'text/x-shellscript';
  if (path.endsWith('.txt') || path.endsWith('.yaml') || path.endsWith('.yml')) return 'text/plain';
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.svg')) return 'image/svg+xml';
  return 'text/plain';
}

function validatePath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0) invalid('path missing', 'path');
  if (path.includes('\u0000') || path.includes('\\') || path.includes(':')) invalid('unsafe path', path);
  if (Buffer.byteLength(path, 'utf8') > SKILL_LIMITS.maxPathBytes) invalid('path too long', path);
  if (path.normalize('NFC') !== path) invalid('path is not NFC', path);
  const segments = path.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.endsWith(' ') ||
      segment.endsWith('.')
    ) {
      invalid('unsafe path segment', path);
    }
    if (Buffer.byteLength(segment, 'utf8') > SKILL_LIMITS.maxPathSegmentBytes) {
      invalid('path segment too long', path);
    }
    if (/[\u0000-\u001f\u007f]/.test(segment)) invalid('control character in path', path);
  }
  if (
    segments.length === 1 &&
    segments[0]?.toLowerCase() === 'skill.md' &&
    path !== 'SKILL.md'
  ) {
    invalid('SKILL.md must be at the package root', path);
  }
  return path;
}

function decodeFile(file: Record<string, unknown>, index: number): {
  path: string;
  encoding: ResourceEncoding;
  content: string;
  bytes: Uint8Array;
} {
  exactKeys(file, ['path', 'encoding', 'content'], `files[${index}]`);
  const path = validatePath(file.path);
  const encoding = readEncoding(file.encoding, `files[${index}].encoding`);
  const content = file.content;
  if (typeof content !== 'string') invalid('content must be a string', `files[${index}].content`);
  let bytes: Uint8Array;
  if (encoding === 'utf8') {
    if (content.includes('\u0000')) invalid('NUL is not allowed in utf8 content', path);
    const encoded = Buffer.from(content, 'utf8');
    if (encoded.toString('utf8') !== content) invalid('invalid UTF-8 string', path);
    bytes = encoded;
  } else {
    if (
      content.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(content)
    ) {
      invalid('invalid base64', path);
    }
    const encoded = Buffer.from(content, 'base64');
    if (encoded.toString('base64') !== content) invalid('non-canonical base64', path);
    bytes = encoded;
  }
  if (bytes.length > SKILL_LIMITS.maxFileBytes) invalid('file too large', path);
  return { path, encoding, content, bytes };
}

function parseFrontmatter(source: string): Record<string, unknown> {
  const text = source;
  const lines = text.split(/\r?\n/);
  if (lines[0] !== '---') invalid('SKILL.md must start with frontmatter');
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === '---') {
      end = index;
      break;
    }
  }
  if (end < 0) invalid('SKILL.md frontmatter is not closed');
  const frontmatter = lines.slice(1, end).join('\n');
  if (Buffer.byteLength(frontmatter, 'utf8') > SKILL_LIMITS.maxFrontmatterBytes) {
    invalid('frontmatter too large');
  }
  const doc = parseDocument(frontmatter, {
    schema: 'core',
    uniqueKeys: true,
    merge: false
  });
  if (doc.errors.length > 0 || doc.warnings.length > 0 || doc.contents === null) {
    invalid('frontmatter YAML is invalid');
  }
  let events = 0;
  function walk(node: unknown, depth: number): void {
    events += 1;
    if (events > SKILL_LIMITS.maxYamlEvents || depth > SKILL_LIMITS.maxYamlDepth) {
      invalid('frontmatter YAML budget exceeded');
    }
    if (isAlias(node)) invalid('YAML aliases are not allowed');
    if (isScalar(node)) {
      if (node.tag !== undefined && !node.tag.startsWith('tag:yaml.org,2002:')) {
        invalid('custom YAML tags are not allowed');
      }
      return;
    }
    if (isMap(node)) {
      if (node.tag !== undefined && !node.tag.startsWith('tag:yaml.org,2002:')) {
        invalid('custom YAML tags are not allowed');
      }
      for (const pair of node.items) {
        if (!isScalar(pair.key) || typeof pair.key.value !== 'string') {
          invalid('frontmatter keys must be strings');
        }
        if (pair.key.value === '<<') invalid('YAML merge keys are not allowed');
        walk(pair.value, depth + 1);
      }
      return;
    }
    if (isSeq(node)) {
      if (node.tag !== undefined && !node.tag.startsWith('tag:yaml.org,2002:')) {
        invalid('custom YAML tags are not allowed');
      }
      for (const item of node.items) walk(item, depth + 1);
      return;
    }
    invalid('unsupported YAML node');
  }
  walk(doc.contents, 0);
  const value = doc.toJS({ maxAliasCount: 0, mapAsMap: false }) as unknown;
  if (!isRecord(value)) invalid('frontmatter must be a mapping');
  const allowed = new Set([
    'name',
    'description',
    'license',
    'compatibility',
    'metadata',
    'allowed-tools',
    'version',
    'id',
    'argument-hint',
    'disable-model-invocation',
    'user-invocable',
    'commands'
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(`unknown frontmatter field '${key}'`);
  }
  const name = value.name;
  if (typeof name !== 'string' || !SKILL_NAME.test(name)) invalid('frontmatter name is invalid');
  const description = value.description;
  if (typeof description !== 'string' || description.trim() === '' || description.length > 4096) {
    invalid('frontmatter description is invalid');
  }
  if (value.license !== undefined && typeof value.license !== 'string') invalid('license must be a string');
  if (value.compatibility !== undefined && typeof value.compatibility !== 'string') {
    invalid('compatibility must be a string');
  }
  if (
    value['allowed-tools'] !== undefined &&
    typeof value['allowed-tools'] !== 'string' &&
    !(
      Array.isArray(value['allowed-tools']) &&
      value['allowed-tools'].every((item) => typeof item === 'string')
    )
  ) {
    invalid('allowed-tools must be a string or string array');
  }
  if (
    value.version !== undefined &&
    typeof value.version !== 'string' &&
    typeof value.version !== 'number'
  ) {
    invalid('version must be a string or number');
  }
  if (value.id !== undefined && typeof value.id !== 'string') invalid('id must be a string');
  if (value['argument-hint'] !== undefined && typeof value['argument-hint'] !== 'string') {
    invalid('argument-hint must be a string');
  }
  if (
    value['disable-model-invocation'] !== undefined &&
    typeof value['disable-model-invocation'] !== 'boolean'
  ) {
    invalid('disable-model-invocation must be a boolean');
  }
  if (value['user-invocable'] !== undefined && typeof value['user-invocable'] !== 'boolean') {
    invalid('user-invocable must be a boolean');
  }
  if (value.commands !== undefined) {
    const commands = value.commands;
    if (Array.isArray(commands)) {
      if (
        !commands.every(
          (item) =>
            typeof item === 'string' ||
            (isRecord(item) && isJsonCompatibleMetadata(item, 0))
        )
      ) {
        invalid('commands must be a string or mapping array');
      }
    } else if (!isRecord(commands) || !isJsonCompatibleMetadata(commands, 0)) {
      invalid('commands must be a string or mapping array');
    }
  }
  if (value.metadata !== undefined) {
    if (!isRecord(value.metadata)) invalid('metadata must be a mapping');
    if (!isJsonCompatibleMetadata(value.metadata, 0)) {
      invalid('metadata values must be JSON-compatible');
    }
  }
  return value;
}

function isJsonCompatibleMetadata(value: unknown, depth: number): boolean {
  if (depth > SKILL_LIMITS.maxYamlDepth) return false;
  if (value === null) return true;
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return true;
  if (Array.isArray(value)) {
    return value.every((item) => isJsonCompatibleMetadata(item, depth + 1));
  }
  if (isRecord(value)) {
    return Object.values(value).every((item) =>
      isJsonCompatibleMetadata(item, depth + 1)
    );
  }
  return false;
}

/**
 * Rewrites the `name` field of an imported SKILL.md copy without ever touching
 * the host file. Prefer a real YAML document round-trip so multi-line or quoted
 * names stay valid; fall back to a JSON-quoted scalar replacement.
 */
export function rewriteSkillFrontmatterName(content: string, name: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return content;
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return content;
  const frontmatter = normalized.slice(4, end);
  try {
    const doc = parseDocument(frontmatter);
    if (doc.errors.length === 0) {
      doc.set('name', name);
      const serialized = doc.toString({ lineWidth: 0 }).replace(/\n+$/, '');
      if (serialized.trim() !== '') {
        return `---\n${serialized}\n${normalized.slice(end + 1)}`;
      }
    }
  } catch {
    // Fall through to the quoted scalar rewrite.
  }
  const quoted = JSON.stringify(name);
  const replacement = /^name\s*:.*$/m.test(frontmatter)
    ? frontmatter.replace(/^name\s*:.*$/m, `name: ${quoted}`)
    : `name: ${quoted}\n${frontmatter}`;
  return `---\n${replacement}\n${normalized.slice(end + 1)}`;
}

export function validateSkillPackage(input: unknown): ValidatedSkillPackage {
  if (!isRecord(input)) invalid('package must be an object');
  exactKeys(input, ['format', 'files'], 'skill package');
  if (input.format !== SKILL_PACKAGE_FORMAT) invalid('unsupported skill package format');
  if (!Array.isArray(input.files) || input.files.length < 1 || input.files.length > SKILL_LIMITS.maxFiles) {
    invalid('files count is invalid');
  }
  const seenPaths = new Set<string>();
  const seenDirectories = new Map<string, string>();
  const decoded = input.files.map((raw, index) => {
    if (!isRecord(raw)) invalid('file entry must be an object', `files[${index}]`);
    const file = decodeFile(raw, index);
    const folded = file.path.toLowerCase();
    if (seenPaths.has(folded) || seenDirectories.has(folded)) invalid('duplicate path', file.path);
    const segments = file.path.split('/');
    for (let cursor = 1; cursor < segments.length; cursor += 1) {
      const directory = segments.slice(0, cursor).join('/');
      const foldedDirectory = directory.toLowerCase();
      if (seenPaths.has(foldedDirectory)) invalid('file/directory collision', file.path);
      const previous = seenDirectories.get(foldedDirectory);
      if (previous !== undefined && previous !== directory) {
        invalid('path spelling collision', file.path);
      }
      seenDirectories.set(foldedDirectory, directory);
    }
    seenPaths.add(folded);
    return file;
  });
  let totalBytes = 0;
  const files: ValidatedSkillPackageFile[] = [];
  let root: ValidatedSkillPackageFile | undefined;
  for (const file of decoded) {
    totalBytes += file.bytes.length;
    if (totalBytes > SKILL_LIMITS.maxTotalBytes) invalid('package is too large');
    const manifestFile: SkillPackageFileManifest = {
      path: file.path,
      encoding: file.encoding,
      mediaType: mediaTypeForPath(file.path, file.encoding),
      size: file.bytes.length,
      sha256: sha256Bytes(file.bytes)
    };
    const validated = { ...manifestFile, content: file.content, bytes: file.bytes };
    files.push(validated);
    if (file.path === 'SKILL.md') root = validated;
  }
  if (!root) invalid('SKILL.md is required');
  if (root.encoding !== 'utf8') invalid('SKILL.md must be utf8');
  parseFrontmatter(root.content);
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const manifestBase = {
    format: SKILL_PACKAGE_FORMAT,
    root: 'SKILL.md' as const,
    files: files.map(({ path, encoding, mediaType, size, sha256 }) => ({
      path,
      encoding,
      mediaType,
      size,
      sha256
    })),
    totalBytes
  };
  const packageHash = sha256Json(manifestBase);
  return {
    manifest: { ...manifestBase, packageHash },
    files
  };
}

function readMcpValue(value: unknown, field: string, nativeInterpreted: boolean): McpValue {
  if (!isRecord(value)) invalid('value must be an object', field);
  if (value.kind === 'literal') {
    exactKeys(value, ['kind', 'value'], field);
    const literal = requiredString(value, 'value', { maxBytes: 16 * 1024, nonBlank: false });
    if (nativeInterpreted && INTERPOLATION.test(literal)) {
      invalid('literal must not use native interpolation', field);
    }
    return { kind: 'literal', value: literal };
  }
  if (value.kind === 'secret') {
    exactKeys(value, ['kind', 'credentialId'], field);
    const credentialId = value.credentialId;
    if (typeof credentialId !== 'string' || !UUID_PATTERN.test(credentialId)) {
      invalid('secret credentialId must be a UUID', field);
    }
    return { kind: 'secret', credentialId };
  }
  invalid("value kind must be 'literal' or 'secret'", field);
}
function readMcpMap(
  value: unknown,
  field: string,
  kind: 'environment' | 'headers'
): Readonly<Record<string, McpValue>> {
  if (value === undefined) return {};
  if (!isRecord(value) || Object.keys(value).length > 64) invalid('map is invalid', field);
  const result: Record<string, McpValue> = Object.create(null) as Record<string, McpValue>;
  const nativeInterpreted = kind === 'headers';
  const seen = new Set<string>();
  for (const [key, raw] of Object.entries(value)) {
    const normalized = kind === 'headers' ? key.toLowerCase() : key;
    if (seen.has(normalized)) invalid('duplicate key', `${field}.${key}`);
    seen.add(normalized);
    if (kind === 'environment') {
      if (
        !ENV_NAME.test(key) ||
        key === 'WORKBENCH_OPENCODE_MODEL_KEY' ||
        INTERNAL_ENV.test(key)
      ) {
        invalid('unsafe environment name', `${field}.${key}`);
      }
    } else if (!HEADER_NAME.test(key)) {
      invalid('unsafe header name', `${field}.${key}`);
    }
    result[key] = readMcpValue(raw, `${field}.${key}`, nativeInterpreted);
  }
  return result;
}
function credentialIds(values: Readonly<Record<string, McpValue>>): readonly string[] {
  return [...new Set(Object.values(values).filter((item) => item.kind === 'secret').map((item) => item.credentialId))].sort();
}

export function validateMcpDefinition(input: unknown): ValidatedMcpDefinition {
  if (!isRecord(input)) invalid('MCP definition must be an object');
  if (input.format !== MCP_DEFINITION_FORMAT) invalid('unsupported MCP definition format');
  if (typeof input.enabled !== 'boolean') invalid('enabled must be a boolean', 'enabled');
  if (input.transport === 'stdio') {
    exactKeys(input, ['format', 'transport', 'enabled', 'command', 'cwd', 'environment'], 'mcp');
    if (
      !Array.isArray(input.command) ||
      input.command.length < 1 ||
      input.command.length > 128 ||
      input.command.some((part) => typeof part !== 'string' || part.length === 0 || part.includes('\u0000'))
    ) {
      invalid('command must be a bounded string array', 'command');
    }
    const cwd = optionalString(input, 'cwd', { maxBytes: 4096 });
    if (cwd !== undefined && !cwd.startsWith('/')) invalid('cwd must be absolute', 'cwd');
    const environment = readMcpMap(input.environment, 'environment', 'environment');
    const definition: McpStdioDefinition = {
      format: MCP_DEFINITION_FORMAT,
      transport: 'stdio',
      enabled: input.enabled,
      command: [...input.command],
      ...(cwd === undefined ? {} : { cwd }),
      ...(Object.keys(environment).length === 0 ? {} : { environment })
    };
    return {
      definition,
      digest: sha256Json(definition),
      credentialIds: credentialIds(environment)
    };
  }
  if (input.transport === 'http') {
    exactKeys(input, ['format', 'transport', 'enabled', 'url', 'headers'], 'mcp');
    const urlValue = requiredString(input, 'url', { maxBytes: 2048 });
    let url: URL;
    try {
      url = new URL(urlValue);
    } catch {
      invalid('url must be absolute', 'url');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') invalid('url must be http(s)', 'url');
    if (url.username !== '' || url.password !== '') invalid('url must not contain userinfo', 'url');
    if (INTERPOLATION.test(urlValue)) invalid('url must not use native interpolation', 'url');
    const headers = readMcpMap(input.headers, 'headers', 'headers');
    const definition: McpHttpDefinition = {
      format: MCP_DEFINITION_FORMAT,
      transport: 'http',
      enabled: input.enabled,
      url: urlValue,
      ...(Object.keys(headers).length === 0 ? {} : { headers })
    };
    return {
      definition,
      digest: sha256Json(definition),
      credentialIds: credentialIds(headers)
    };
  }
  invalid("transport must be 'stdio' or 'http'", 'transport');
}

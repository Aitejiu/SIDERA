import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  AgentRevisionConflictError,
  type AgentProfile,
  type AgentProfileRegistry,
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
import { isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
import {
  createSkillSourceStore,
  createSkillUpdateJobStore,
  type RemoteSkillFetcherPort,
  type RemoteSkillFetchInput,
  type RemoteSkillFetchResult,
  type SkillSourceChannel,
  type SkillSourceRecord,
  type SkillSourceStore,
  type SkillUpdateJob,
  type SkillUpdateJobStore
} from '../../shared/skill-update-ports.js';

export interface SkillsModuleOptions {
  readonly skills: SkillRegistry;
  readonly profiles?: AgentProfileRegistry;
  readonly dataDir?: string;
  readonly hostHomeDir?: string;
  readonly homeDir?: string;
  readonly remoteSkillFetcher?: RemoteSkillFetcherPort;
  readonly sourceStore?: SkillSourceStore;
  readonly jobStore?: SkillUpdateJobStore;
  readonly uiEvents?: UiEventBus;
}

export interface SkillsModule {
  readonly name: 'skills';
  register(app: FastifyInstance): void;
  dispose(): void;
}

interface LockSourceInfo {
  readonly slug: string;
  readonly channel: 'github' | 'well_known';
  readonly sourceLabel: string;
  readonly sourceUrl?: string;
  readonly installedVersion?: string;
  readonly latestVersion?: string;
  readonly installedHash?: string;
  readonly latestHash?: string;
  readonly updateAvailable?: boolean;
  readonly sourceMeta: Record<string, unknown>;
}

interface PublicSkillUpdateItem {
  readonly slug: string;
  readonly channel: SkillSourceChannel;
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly sourceLabel: string;
  readonly sourceDir?: string;
  readonly sourceUrl?: string;
  readonly installedHash?: string;
  readonly latestHash?: string;
  readonly lastCheckedAt?: string;
  readonly updatedAt?: string;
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

function readSkillMarkdown(skill: SkillEntryRecord): string {
  try {
    return fs.readFileSync(path.join(skill.sourceDir, 'SKILL.md'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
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

function parseIncludeArchivedQuery(rawQuery: unknown): boolean {
  if (typeof rawQuery !== 'object' || rawQuery === null) return false;
  const query = rawQuery as Record<string, unknown>;
  const value = query.includeArchived;
  return value === true || value === 'true' || value === '1' || value === 1;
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

function skillSourcesOf(skill: SkillEntryRecord): string[] {
  const sources = skill.metadata?.sources;
  return Array.isArray(sources)
    ? sources.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function skillDescriptionOf(skill: SkillEntryRecord): string {
  const custom = skill.metadata?.description;
  return typeof custom === 'string' && custom.length > 0 ? custom : skill.description;
}

function normalizePackageInputFiles(rawFiles: unknown): Record<string, string | Uint8Array> | null {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null;
  const files: Record<string, string | Uint8Array> = {};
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
    const encoding = file.encoding === 'base64' ? 'base64' : 'utf8';
    files[file.path.trim()] =
      encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content;
  }
  return files;
}

function configuredSourcesOf(rawConfiguration: unknown): readonly string[] | undefined {
  if (typeof rawConfiguration !== 'object' || rawConfiguration === null || Array.isArray(rawConfiguration)) {
    return undefined;
  }
  const rawSources = (rawConfiguration as Record<string, unknown>).sources;
  if (!Array.isArray(rawSources)) return undefined;
  return rawSources.filter((entry): entry is string => typeof entry === 'string');
}

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function normalizeExtraFiles(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value, 'extraFiles');
  const result: Record<string, string> = {};
  for (const [filePath, content] of Object.entries(record)) {
    if (typeof content !== 'string') {
      throw badRequest(`extraFiles["${filePath}"] must be a string`);
    }
    result[filePath] = content;
  }
  return result;
}

function normalizeSlugLike(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/::/g, '--')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{3,}/g, '--')
    .replace(/^-+|-+$/g, '');
}

function extractFrontmatter(markdown: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown.replace(/^\uFEFF/, ''));
  return match?.[1] ?? null;
}

function extractVersionFromMarkdown(markdown: string): string | undefined {
  const frontmatter = extractFrontmatter(markdown);
  if (!frontmatter) return undefined;
  const match = /^\s*version\s*:\s*["']?([^\s"'#]+)["']?\s*$/m.exec(frontmatter);
  return match?.[1]?.trim() || undefined;
}

function extractNameDescriptionFromMarkdown(
  markdown: string
): { readonly name?: string; readonly description?: string } {
  const frontmatter = extractFrontmatter(markdown);
  if (!frontmatter) return {};
  const scalar = (key: string): string | undefined => {
    const match = new RegExp(
      `^\\s*${key}\\s*:\\s*(?:"((?:\\\\.|[^"\\\\])*)"|'((?:''|[^'])*)'|([^#\\r\\n]+))\\s*$`,
      'm'
    ).exec(frontmatter);
    if (!match) return undefined;
    const raw = match[1] ?? match[2] ?? match[3] ?? '';
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    if (match[1] !== undefined) {
      try {
        return JSON.parse(`"${match[1]}"`) as string;
      } catch {
        return trimmed;
      }
    }
    if (match[2] !== undefined) return match[2].replace(/''/g, "'");
    return trimmed;
  };
  return {
    ...(scalar('name') ? { name: scalar('name') } : {}),
    ...(scalar('description') ? { description: scalar('description') } : {})
  };
}

function generateSkillMarkdown(name: string, description: string, body: string): string {
  const normalizedBody = body.replace(/^\r?\n/, '');
  return `---\nname: ${JSON.stringify(name.trim())}\ndescription: ${JSON.stringify(description.trim())}\n---\n\n${normalizedBody}`;
}

function resolveSkillMarkdown(
  body: Record<string, unknown>,
  existingContent?: string
): string {
  if (typeof body.content === 'string') return body.content;
  const hasFormFields =
    body.name !== undefined || body.description !== undefined || body.body !== undefined;
  if (!hasFormFields) {
    throw badRequest('content must be a string containing SKILL.md markdown');
  }
  const existingMeta = existingContent ? extractNameDescriptionFromMarkdown(existingContent) : {};
  const rawName = typeof body.name === 'string' ? body.name.trim() : '';
  const rawDescription =
    typeof body.description === 'string' ? body.description.trim() : '';
  const name = rawName || existingMeta.name || '';
  const description = rawDescription || existingMeta.description || '';
  if (name.length === 0) throw badRequest('name must be a non-empty string');
  if (description.length === 0) throw badRequest('description must be a non-empty string');
  if (body.body !== undefined && typeof body.body !== 'string') {
    throw badRequest('body must be a string');
  }
  let contentBody = typeof body.body === 'string' ? body.body : '';
  if (body.body === undefined && existingContent) {
    contentBody = existingContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  }
  return generateSkillMarkdown(name, description, contentBody);
}

function readStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return undefined;
}

function normalizeLockSlug(raw: string): string {
  const slug = normalizeSlugLike(raw);
  return slug.length > 0 ? slug : raw.trim().toLowerCase();
}

function deriveLockChannel(record: Record<string, unknown>): 'github' | 'well_known' | null {
  const typeValues = [
    record.sourceType,
    record.type,
    record.channel,
    record.kind,
    record.registry
  ];
  for (const value of typeValues) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, '-');
    if (normalized.includes('well')) return 'well_known';
    if (normalized.includes('github')) return 'github';
  }
  const sourceValues = [
    record.sourceUrl,
    record.url,
    record.source,
    record.origin,
    record.homepage,
    record.repo
  ];
  for (const value of sourceValues) {
    if (typeof value !== 'string') continue;
    const normalized = value.trim().toLowerCase();
    if (normalized.length === 0) continue;
    if (normalized.includes('well-known') || normalized.includes('well_known')) {
      return 'well_known';
    }
    if (normalized.includes('github.com') || normalized.startsWith('github:')) {
      return 'github';
    }
  }
  const source = typeof record.source === 'string' ? record.source.trim() : '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source)) return 'github';
  return null;
}

function readSkillLock(hostHomeDir: string): Map<string, LockSourceInfo> {
  const result = new Map<string, LockSourceInfo>();
  const filePath = path.join(path.resolve(hostHomeDir), '.agents', '.skill-lock.json');
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch {
    return result;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return result;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return result;
  const root = parsed as Record<string, unknown>;
  const entries: Array<[string, unknown]> = [];
  const skillsField = root.skills;
  if (Array.isArray(skillsField)) {
    for (const entry of skillsField) {
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const key = readStringField(rec, ['slug', 'name', 'id', 'skill']) ?? '';
        entries.push([key, entry]);
      }
    }
  } else if (typeof skillsField === 'object' && skillsField !== null) {
    for (const [key, entry] of Object.entries(skillsField as Record<string, unknown>)) {
      entries.push([key, entry]);
    }
  } else {
    for (const [key, entry] of Object.entries(root)) {
      if (key === 'version' || key === 'schema' || key === 'updatedAt' || key === 'lockfileVersion') {
        continue;
      }
      if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
        entries.push([key, entry]);
      }
    }
  }

  for (const [key, rawEntry] of entries) {
    const record: Record<string, unknown> =
      typeof rawEntry === 'string'
        ? { source: rawEntry }
        : typeof rawEntry === 'object' && rawEntry !== null && !Array.isArray(rawEntry)
          ? (rawEntry as Record<string, unknown>)
          : {};
    const channel = deriveLockChannel(record);
    if (!channel) continue;
    const slugRaw =
      readStringField(record, ['slug', 'name', 'id']) ?? key.trim() ?? '';
    const sourceRaw = readStringField(record, ['source', 'repo']);
    const urlRaw = readStringField(record, ['sourceUrl', 'url', 'homepage']);
    let sourceUrl = urlRaw;
    if (!sourceUrl && sourceRaw) {
      if (/^https?:\/\//i.test(sourceRaw)) {
        sourceUrl = sourceRaw;
      } else if (channel === 'github') {
        sourceUrl = `https://github.com/${sourceRaw.replace(/^github:/i, '')}`;
      }
    }
    const sourceLabel =
      readStringField(record, ['sourceLabel', 'label']) ??
      sourceRaw ??
      sourceUrl ??
      channel;
    const installedVersion = readStringField(record, [
      'installedVersion',
      'version',
      'ref',
      'tag',
      'resolvedVersion',
      'commit'
    ]);
    const latestVersion = readStringField(record, ['latestVersion', 'latest', 'targetVersion']);
    const installedHash = readStringField(record, [
      'installedHash',
      'contentHash',
      'skillFolderHash',
      'hash'
    ]);
    const latestHash = readStringField(record, ['latestHash', 'targetHash']);
    const explicitUpdate = record.updateAvailable;
    const info: LockSourceInfo = {
      slug: normalizeLockSlug(slugRaw),
      channel,
      sourceLabel,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      ...(installedHash ? { installedHash } : {}),
      ...(latestHash ? { latestHash } : {}),
      ...(typeof explicitUpdate === 'boolean' ? { updateAvailable: explicitUpdate } : {}),
      sourceMeta: { ...record }
    };
    if (info.slug.length > 0) {
      result.set(info.slug, info);
      if (key.trim().length > 0) {
        const normalizedKey = normalizeLockSlug(key);
        if (normalizedKey.length > 0 && !result.has(normalizedKey)) result.set(normalizedKey, info);
      }
    }
  }
  return result;
}

function findLockInfo(
  lock: Map<string, LockSourceInfo>,
  slug: string,
  name?: string
): LockSourceInfo | null {
  const normalizedSlug = normalizeLockSlug(slug);
  const direct = lock.get(normalizedSlug) ?? lock.get(normalizeSlugLike(slug));
  if (direct) return direct;
  if (name) {
    const normalizedName = normalizeLockSlug(name);
    return lock.get(normalizedName) ?? lock.get(normalizeSlugLike(name)) ?? null;
  }
  return null;
}

function createInMemorySourceStore(): SkillSourceStore {
  const records = new Map<string, SkillSourceRecord>();
  return {
    get(slug: string): SkillSourceRecord | null {
      return records.get(slug) ?? null;
    },
    list(): readonly SkillSourceRecord[] {
      return [...records.values()].sort((a, b) => a.slug.localeCompare(b.slug));
    },
    upsert(slug, patch): SkillSourceRecord {
      const next: SkillSourceRecord = {
        ...(records.get(slug) ?? { slug, channel: 'local_created', sourceLabel: 'local_created' }),
        ...patch,
        slug,
        updatedAt: new Date().toISOString()
      };
      records.set(slug, next);
      return { ...next };
    },
    remove(slug: string): boolean {
      return records.delete(slug);
    },
    filePath(): string {
      return ':memory:';
    }
  };
}

function createInMemoryJobStore(): SkillUpdateJobStore {
  const jobs: SkillUpdateJob[] = [];
  return {
    list(): readonly SkillUpdateJob[] {
      return [...jobs].sort((a, b) => b.queuedAt.localeCompare(a.queuedAt));
    },
    save(job: SkillUpdateJob): void {
      const index = jobs.findIndex((entry) => entry.id === job.id);
      if (index >= 0) jobs[index] = job;
      else jobs.unshift(job);
      if (jobs.length > 200) jobs.splice(200);
    },
    filePath(): string {
      return ':memory:';
    }
  };
}

function normalizeProfileIds(value: unknown, fieldName: string): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw badRequest(`${fieldName} must be an array of profile IDs`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw badRequest(`${fieldName} entries must be non-empty strings`);
    }
    const id = entry.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalizeSlugList(value: unknown, fieldName: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest(`${fieldName} must be a non-empty array of skill slugs`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw badRequest(`${fieldName} entries must be non-empty strings`);
    }
    const slug = entry.trim();
    if (seen.has(slug)) continue;
    seen.add(slug);
    result.push(slug);
  }
  return result;
}

function hasRemoteFetcher(fetcher?: RemoteSkillFetcherPort): boolean {
  if (!fetcher) return false;
  return Boolean(
    fetcher.checkUpdate ||
      fetcher.check ||
      fetcher.fetchUpdate ||
      fetcher.fetch ||
      fetcher.update
  );
}

function hasRemoteCoordinate(
  channel: 'github' | 'well_known',
  sourceUrl: string | undefined,
  sourceMeta: Readonly<Record<string, unknown>> | undefined
): boolean {
  const meta = sourceMeta ?? {};
  const source = typeof meta.source === 'string' ? meta.source.trim() : '';
  const metaUrl =
    typeof meta.sourceUrl === 'string'
      ? meta.sourceUrl.trim()
      : typeof meta.url === 'string'
        ? meta.url.trim()
        : '';
  const urlCandidate = (sourceUrl ?? metaUrl ?? '').trim();
  if (channel === 'github') {
    const sourceCandidate = source.replace(/^github:/i, '').trim();
    const githubUrlPattern = /^(?:https?:\/\/)?(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+/i;
    const rawUrlPattern = /^https?:\/\/raw\.githubusercontent\.com\/[^/\s]+\/[^/\s]+/i;
    const ownerRepoPattern = /^[^/\s]+\/[^/\s]+(?:\.git)?$/i;
    return (
      githubUrlPattern.test(sourceCandidate) ||
      rawUrlPattern.test(sourceCandidate) ||
      ownerRepoPattern.test(sourceCandidate) ||
      githubUrlPattern.test(urlCandidate) ||
      rawUrlPattern.test(urlCandidate) ||
      ownerRepoPattern.test(urlCandidate)
    );
  }
  for (const candidate of [urlCandidate, source, metaUrl]) {
    if (!candidate) continue;
    try {
      if (new URL(candidate).protocol === 'https:') return true;
    } catch {
      // Try the next candidate coordinate.
    }
  }
  return false;
}

function canOneClickRemote(
  fetcher: RemoteSkillFetcherPort | undefined,
  channel: 'github' | 'well_known',
  sourceUrl: string | undefined,
  sourceMeta: Readonly<Record<string, unknown>> | undefined
): boolean {
  return hasRemoteFetcher(fetcher) && hasRemoteCoordinate(channel, sourceUrl, sourceMeta);
}

type LooseRemoteFetcher = RemoteSkillFetcherPort &
  Record<string, unknown> & {
    readonly checkForUpdate?: RemoteSkillFetcherPort['checkUpdate'];
    readonly inspect?: RemoteSkillFetcherPort['checkUpdate'];
    readonly download?: RemoteSkillFetcherPort['fetchUpdate'];
    readonly pull?: RemoteSkillFetcherPort['fetchUpdate'];
    readonly update?: RemoteSkillFetcherPort['fetchUpdate'];
  };

async function invokeRemoteMethod(
  fetcher: LooseRemoteFetcher,
  names: readonly string[],
  input: RemoteSkillFetchInput
): Promise<RemoteSkillFetchResult | null> {
  for (const name of names) {
    const candidate = (fetcher as Record<string, unknown>)[name];
    if (typeof candidate !== 'function') continue;
    try {
      const raw = await (candidate as (arg: RemoteSkillFetchInput) => unknown).call(
        fetcher,
        input
      );
      if (raw && typeof raw === 'object') {
        const record = raw as Record<string, unknown>;
        const normalized: Record<string, unknown> = { ...record };
        const nested =
          record.skill && typeof record.skill === 'object' && !Array.isArray(record.skill)
            ? (record.skill as Record<string, unknown>)
            : null;
        if (nested) {
          for (const [key, value] of Object.entries(nested)) {
            if (normalized[key] === undefined) normalized[key] = value;
          }
        }
        if (typeof normalized.latestVersion !== 'string') {
          if (typeof normalized.version === 'string') normalized.latestVersion = normalized.version;
        }
        if (typeof normalized.latestContent !== 'string') {
          for (const key of ['skillMd', 'skillMdContent', 'markdown', 'body', 'content']) {
            if (typeof normalized[key] === 'string') {
              normalized.latestContent = normalized[key];
              break;
            }
          }
        }
        if (typeof normalized.content !== 'string' && typeof normalized.latestContent === 'string') {
          normalized.content = normalized.latestContent;
        }
        if (typeof normalized.latestHash !== 'string' && typeof normalized.hash === 'string') {
          normalized.latestHash = normalized.hash;
        }
        if (
          typeof normalized.updateAvailable !== 'boolean' &&
          typeof normalized.hasUpdate === 'boolean'
        ) {
          normalized.updateAvailable = normalized.hasUpdate;
        }
        return normalized as RemoteSkillFetchResult;
      }
    } catch {
      // Try the next supported fetcher method alias.
    }
  }
  return null;
}

async function callRemoteCheck(
  fetcher: RemoteSkillFetcherPort | undefined,
  input: RemoteSkillFetchInput
): Promise<RemoteSkillFetchResult | null> {
  if (!fetcher) return null;
  if (typeof fetcher === 'function') {
    try {
      return (await (fetcher as unknown as (arg: RemoteSkillFetchInput) => unknown)(input)) as RemoteSkillFetchResult | null;
    } catch {
      return null;
    }
  }
  return invokeRemoteMethod(fetcher as LooseRemoteFetcher, [
    'checkUpdate',
    'check',
    'checkForUpdate',
    'inspect',
    'fetchLatest',
    'fetchUpdate',
    'fetch',
    'update'
  ], input);
}

async function callRemoteFetch(
  fetcher: RemoteSkillFetcherPort | undefined,
  input: RemoteSkillFetchInput
): Promise<RemoteSkillFetchResult | null> {
  if (!fetcher) return null;
  if (typeof fetcher === 'function') {
    try {
      return (await (fetcher as unknown as (arg: RemoteSkillFetchInput) => unknown)(input)) as RemoteSkillFetchResult | null;
    } catch {
      return null;
    }
  }
  return invokeRemoteMethod(fetcher as LooseRemoteFetcher, [
    'fetchUpdate',
    'fetch',
    'fetchLatest',
    'downloadUpdate',
    'download',
    'pull',
    'update',
    'getLatest',
    'checkUpdate',
    'check'
  ], input);
}

function recordToPublicItem(record: SkillSourceRecord): PublicSkillUpdateItem {
  const hashVersion = (record.installedHash ?? 'local').slice(0, 12);
  const installedVersion = record.installedVersion ?? hashVersion;
  return {
    slug: record.slug,
    channel: record.channel,
    installedVersion,
    latestVersion: record.latestVersion ?? installedVersion,
    updateAvailable: record.updateAvailable === true,
    canOneClickUpdate: record.canOneClickUpdate === true,
    sourceLabel: record.sourceLabel,
    ...(record.sourceDir ? { sourceDir: record.sourceDir } : {}),
    ...(record.sourceUrl ? { sourceUrl: record.sourceUrl } : {}),
    ...(record.installedHash ? { installedHash: record.installedHash } : {}),
    ...(record.latestHash ? { latestHash: record.latestHash } : {}),
    ...(record.lastCheckedAt ? { lastCheckedAt: record.lastCheckedAt } : {}),
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {})
  };
}

export function createSkillsModule(options: SkillsModuleOptions): SkillsModule {
  const { skills, profiles, remoteSkillFetcher } = options;
  const dataDir = options.dataDir;
  const hostHomeDir = path.resolve(options.hostHomeDir ?? options.homeDir ?? os.homedir());
  const sourceStore =
    options.sourceStore ?? (dataDir ? createSkillSourceStore(dataDir) : createInMemorySourceStore());
  const jobStore =
    options.jobStore ?? (dataDir ? createSkillUpdateJobStore(dataDir) : createInMemoryJobStore());

  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let jobChain: Promise<void> = Promise.resolve();

  const publishResources = (): void => {
    options.uiEvents?.publish('catalog.changed', { resource: 'resources' });
  };

  const skillSourceLabel = (dirPath: string): string => {
    const normalized = path.resolve(dirPath).split(path.sep);
    const joined = normalized.join('/');
    if (joined.includes('/.agents/')) return 'agents';
    if (joined.includes('/.claude/')) return 'claude';
    if (joined.includes('/.codex/')) return 'codex';
    if (joined.includes('/.gemini/')) return 'gemini';
    if (joined.includes('/.config/opencode/')) return 'opencode';
    return path.basename(path.dirname(path.resolve(dirPath))) || 'local';
  };

  const directorySnapshot = (
    dirPath: string
  ): { readonly hash: string; readonly fileCount: number } => {
    const root = path.resolve(dirPath);
    const entries: Array<{ readonly path: string; readonly buffer: Buffer }> = [];
    const walk = (currentDir: string): void => {
      let children: fs.Dirent[];
      try {
        children = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (child.name === '.DS_Store') continue;
        const fullPath = path.join(currentDir, child.name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(fullPath);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          walk(fullPath);
          continue;
        }
        if (!stat.isFile()) continue;
        entries.push({
          path: path.relative(root, fullPath).split(path.sep).join('/'),
          buffer: fs.readFileSync(fullPath)
        });
      }
    };
    walk(root);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const hash = createHash('sha256');
    for (const entry of entries) {
      hash.update(entry.path);
      hash.update('\0');
      hash.update(entry.buffer);
      hash.update('\0');
    }
    return { hash: hash.digest('hex'), fileCount: entries.length };
  };

  const syncSkillMetadata = (
    skill: SkillEntryRecord,
    sources?: readonly string[]
  ): SkillEntryRecord => {
    const existingMeta = skill.metadata ?? {};
    const existingSources = Array.isArray(existingMeta.sources)
      ? existingMeta.sources.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const nextSources = sources !== undefined ? [...sources] : existingSources;
    const existingDescription =
      typeof existingMeta.description === 'string' ? existingMeta.description : '';
    const nextDescription = existingDescription || skill.description;
    if (
      existingMeta.description === nextDescription &&
      existingSources.length === nextSources.length &&
      existingSources.every((entry, index) => entry === nextSources[index])
    ) {
      return skill;
    }
    return skills.updateSkillMetadata(skill.slug, {
      metadata: { ...existingMeta, description: nextDescription, sources: nextSources }
    });
  };

  const mapRevisionConflict = (error: unknown): never => {
    if (error instanceof AgentRevisionConflictError) {
      throw conflict(error.message, 'revision_conflict');
    }
    throw error;
  };

  const parseExpectedRevision = (value: unknown): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw badRequest('expectedRevision must be a positive integer');
    }
    return value;
  };

  const strategyLabelFor = (channel: SkillSourceChannel): string => {
    if (channel === 'github') return 'GitHub 技能源';
    if (channel === 'well_known') return 'Well-Known 制品源';
    if (channel === 'host_directory') return '本机技能目录';
    return '本地自建';
  };

  const uiSkillJob = (job: SkillUpdateJob): Record<string, unknown> => {
    const skill = skills.getSkill(job.slug);
    const record = sourceStore.get(job.slug);
    const channel = job.channel ?? record?.channel ?? 'local_created';
    const updatedRoleIds = (profiles?.listProfiles() ?? [])
      .filter((profile) => profile.skillSlugs.includes(job.slug))
      .map((profile) => profile.id);
    return {
      jobId: job.id,
      resourceId: `skill:${job.slug}`,
      slug: job.slug,
      name: skill?.name ?? job.slug,
      status: job.status,
      strategy: channel,
      strategyLabel: strategyLabelFor(channel),
      previousVersion: job.previousVersion ?? '',
      currentVersion: job.latestVersion ?? '',
      targetVersion: job.latestVersion ?? '',
      updated: job.status === 'succeeded' && job.latestVersion !== job.previousVersion,
      updatedRoleIds,
      outputSummary: job.message ?? '',
      errorMessage: job.error ?? '',
      displayCommand: null,
      queuedAt: job.queuedAt,
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {})
    };
  };

  const stripSkillResourceId = (value: string): string =>
    value.startsWith('skill:') ? value.slice('skill:'.length).trim() : value.trim();

  const toUiSkillItem = (skill: SkillEntryRecord): Record<string, unknown> => {
    let packageHash: string | undefined;
    try {
      packageHash = skills.computePackageHash(skill.slug);
    } catch {
      packageHash = undefined;
    }
    return {
      slug: skill.slug,
      resourceId: `skill:${skill.slug}`,
      kind: 'skill',
      name: skill.name,
      description: skillDescriptionOf(skill),
      archived: skill.archived === true,
      revision: skill.revision ?? 1,
      configuration: {
        slug: skill.slug,
        sources: skillSourcesOf(skill)
      },
      ...(packageHash ? { packageHash } : {}),
      package: readSkillPackage(skills, skill.slug)
    };
  };

  const slugParam = (raw: string | undefined): string => {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length === 0) return '';
    return stripSkillResourceId(decodeParam(value));
  };

  const validateProfileIds = (ids: readonly string[]): void => {
    if (ids.length === 0) return;
    if (!profiles) {
      throw badRequest('Profiles registry is not configured for skill assignment', 'profiles_unavailable');
    }
    for (const id of ids) {
      if (!profiles.getProfile(id)) {
        throw notFound(`Profile not found: ${id}`, 'profile_not_found');
      }
    }
  };

  const assignSlugsToProfiles = (
    ids: readonly string[],
    slugs: readonly string[],
    mode: 'add' | 'replace' = 'add'
  ): readonly AgentProfile[] => {
    if (!profiles || ids.length === 0) return [];
    validateProfileIds(ids);
    const updated: AgentProfile[] = [];
    for (const id of ids) {
      const profile = profiles.getProfile(id);
      if (!profile) continue;
      const current = Array.isArray(profile.skillSlugs) ? profile.skillSlugs : [];
      const next =
        mode === 'replace'
          ? [...new Set(slugs)]
          : [...new Set([...current, ...slugs])];
      const saved = profiles.upsertProfile({ ...profile, skillSlugs: next });
      updated.push(saved);
    }
    return updated;
  };

  const lockEntries = (): Map<string, LockSourceInfo> => readSkillLock(hostHomeDir);

  const buildRemoteRecordPatch = (
    skill: SkillEntryRecord,
    lockInfo: LockSourceInfo,
    installedMarkdown: string,
    options: { readonly originInitial: boolean }
  ): Partial<Omit<SkillSourceRecord, 'slug'>> => {
    const installedHash = sha256(installedMarkdown);
    const contentVersion = extractVersionFromMarkdown(installedMarkdown) ?? installedHash.slice(0, 12);
    const existing = sourceStore.get(skill.slug);
    const installedVersion = options.originInitial
      ? (lockInfo.installedVersion ?? contentVersion)
      : (existing?.installedVersion ?? lockInfo.installedVersion ?? contentVersion);
    const latestVersion = lockInfo.latestVersion ?? installedVersion;
    const latestHash = lockInfo.latestHash ?? installedHash;
    const explicitUpdate =
      typeof lockInfo.updateAvailable === 'boolean' ? lockInfo.updateAvailable : null;
    const updateAvailable =
      explicitUpdate ??
      (latestVersion !== installedVersion ||
        (lockInfo.latestHash !== undefined && latestHash !== installedHash));
    return {
      channel: lockInfo.channel,
      sourceLabel: lockInfo.sourceLabel,
      ...(lockInfo.sourceUrl ? { sourceUrl: lockInfo.sourceUrl } : {}),
      installedVersion,
      latestVersion,
      installedHash,
      latestHash,
      updateAvailable,
      canOneClickUpdate: canOneClickRemote(
        remoteSkillFetcher,
        lockInfo.channel,
        lockInfo.sourceUrl,
        lockInfo.sourceMeta
      ),
      sourceMeta: lockInfo.sourceMeta
    };
  };

  const ensureSkillSource = (skill: SkillEntryRecord): SkillSourceRecord => {
    const existing = sourceStore.get(skill.slug);
    if (existing) return existing;
    const markdown = readSkillMarkdown(skill);
    const lockInfo = findLockInfo(lockEntries(), skill.slug, skill.name);
    if (lockInfo) {
      return sourceStore.upsert(
        skill.slug,
        buildRemoteRecordPatch(skill, lockInfo, markdown, { originInitial: true })
      );
    }
    const installedHash = sha256(markdown);
    const version = extractVersionFromMarkdown(markdown) ?? installedHash.slice(0, 12);
    return sourceStore.upsert(skill.slug, {
      channel: 'local_created',
      sourceLabel: '工作台内创建',
      installedVersion: version,
      latestVersion: version,
      installedHash,
      latestHash: installedHash,
      updateAvailable: false,
      canOneClickUpdate: false
    });
  };

  const recordSkillWrite = (
    skill: SkillEntryRecord,
    origin: { readonly kind: 'created' | 'edited' } | { readonly kind: 'host_import'; readonly sourceDir: string }
  ): SkillSourceRecord => {
    const markdown = readSkillMarkdown(skill);
    const installedHash = sha256(markdown);
    const contentVersion = extractVersionFromMarkdown(markdown) ?? installedHash.slice(0, 12);
    const existing = sourceStore.get(skill.slug);
    const lockInfo = findLockInfo(lockEntries(), skill.slug, skill.name);
    const currentLock = lockEntries();
    const matchedLock = findLockInfo(currentLock, skill.slug, skill.name);

    if (origin.kind === 'host_import') {
      const sourceMd = (() => {
        try {
          return fs.readFileSync(path.join(origin.sourceDir, 'SKILL.md'), 'utf8');
        } catch {
          return markdown;
        }
      })();
      if (matchedLock && matchedLock.channel === 'github') {
        return sourceStore.upsert(
          skill.slug,
          buildRemoteRecordPatch(skill, matchedLock, markdown, { originInitial: true })
        );
      }
      if (matchedLock && matchedLock.channel === 'well_known') {
        return sourceStore.upsert(
          skill.slug,
          buildRemoteRecordPatch(skill, matchedLock, markdown, { originInitial: true })
        );
      }
      const version =
        extractVersionFromMarkdown(sourceMd) ?? contentVersion;
      return sourceStore.upsert(skill.slug, {
        channel: 'host_directory',
        sourceLabel: origin.sourceDir,
        sourceDir: origin.sourceDir,
        installedVersion: version,
        latestVersion: version,
        installedHash,
        latestHash: sha256(sourceMd),
        updateAvailable: false,
        canOneClickUpdate: true
      });
    }

    if (existing) {
      if (existing.channel === 'local_created' && lockInfo) {
        return sourceStore.upsert(
          skill.slug,
          buildRemoteRecordPatch(skill, lockInfo, markdown, { originInitial: true })
        );
      }
      if (existing.channel === 'local_created') {
        return sourceStore.upsert(skill.slug, {
          channel: 'local_created',
          sourceLabel: existing.sourceLabel || '工作台内创建',
          installedVersion: contentVersion,
          latestVersion: contentVersion,
          installedHash,
          latestHash: installedHash,
          updateAvailable: false,
          canOneClickUpdate: false
        });
      }
      if (existing.channel === 'host_directory') {
        const latestHash = existing.latestHash ?? installedHash;
        return sourceStore.upsert(skill.slug, {
          channel: 'host_directory',
          sourceLabel: existing.sourceLabel,
          ...(existing.sourceDir ? { sourceDir: existing.sourceDir } : {}),
          installedVersion: contentVersion,
          latestVersion: existing.latestVersion ?? contentVersion,
          installedHash,
          latestHash,
          updateAvailable: latestHash !== installedHash,
          canOneClickUpdate: existing.canOneClickUpdate === true
        });
      }
      const currentLatest = existing.latestVersion ?? existing.installedVersion ?? contentVersion;
      const currentLatestHash = existing.latestHash ?? installedHash;
      const remoteChannel =
        existing.channel === 'github' || existing.channel === 'well_known'
          ? existing.channel
          : null;
      const effectiveSourceUrl = lockInfo?.sourceUrl ?? existing.sourceUrl;
      const effectiveSourceMeta = lockInfo?.sourceMeta ?? existing.sourceMeta;
      return sourceStore.upsert(skill.slug, {
        ...(remoteChannel ? { channel: remoteChannel } : {}),
        sourceLabel: lockInfo?.sourceLabel ?? existing.sourceLabel,
        ...(lockInfo?.sourceUrl ? { sourceUrl: lockInfo.sourceUrl } : {}),
        installedVersion: contentVersion,
        latestVersion: currentLatest,
        installedHash,
        latestHash: currentLatestHash,
        updateAvailable:
          currentLatest !== contentVersion || currentLatestHash !== installedHash,
        canOneClickUpdate: remoteChannel
          ? canOneClickRemote(
              remoteSkillFetcher,
              remoteChannel,
              effectiveSourceUrl,
              effectiveSourceMeta
            )
          : false,
        ...(lockInfo ? { sourceMeta: lockInfo.sourceMeta } : {})
      });
    }

    if (lockInfo) {
      return sourceStore.upsert(
        skill.slug,
        buildRemoteRecordPatch(skill, lockInfo, markdown, { originInitial: true })
      );
    }
    return sourceStore.upsert(skill.slug, {
      channel: 'local_created',
      sourceLabel: '工作台内创建',
      installedVersion: contentVersion,
      latestVersion: contentVersion,
      installedHash,
      latestHash: installedHash,
      updateAvailable: false,
      canOneClickUpdate: false
    });
  };

  const refreshSkillSource = async (skill: SkillEntryRecord): Promise<SkillSourceRecord> => {
    const now = new Date().toISOString();
    const existing = ensureSkillSource(skill);
    const markdown = readSkillMarkdown(skill);
    const currentHash = sha256(markdown);
    const currentVersion = extractVersionFromMarkdown(markdown) ?? currentHash.slice(0, 12);
    const lock = findLockInfo(lockEntries(), skill.slug, skill.name);

    if (existing.channel === 'local_created' && lock) {
      const initial = buildRemoteRecordPatch(skill, lock, markdown, { originInitial: true });
      const next = sourceStore.upsert(skill.slug, { ...initial, lastCheckedAt: now });
      return refreshSkillSource(skillWithUpdated(existing.slug));
    }

    if (existing.channel === 'local_created') {
      return sourceStore.upsert(skill.slug, {
        channel: 'local_created',
        sourceLabel: existing.sourceLabel || '工作台内创建',
        installedVersion: currentVersion,
        latestVersion: currentVersion,
        installedHash: currentHash,
        latestHash: currentHash,
        updateAvailable: false,
        canOneClickUpdate: false,
        lastCheckedAt: now
      });
    }

    if (existing.channel === 'host_directory') {
      const installedVersion = currentVersion;
      const sourceDir = existing.sourceDir;
      let latestHash = currentHash;
      let latestVersion = installedVersion;
      let updateAvailable = false;
      let canOneClickUpdate = false;
      if (sourceDir) {
        try {
          const sourceMd = fs.readFileSync(path.join(sourceDir, 'SKILL.md'), 'utf8');
          latestHash = sha256(sourceMd);
          latestVersion =
            extractVersionFromMarkdown(sourceMd) ?? latestHash.slice(0, 12);
          updateAvailable = latestHash !== currentHash;
          canOneClickUpdate = true;
        } catch {
          latestHash = currentHash;
          latestVersion = installedVersion;
          updateAvailable = false;
          canOneClickUpdate = false;
        }
      }
      return sourceStore.upsert(skill.slug, {
        channel: 'host_directory',
        sourceLabel: existing.sourceLabel || sourceDir || '本机目录',
        ...(sourceDir ? { sourceDir } : {}),
        installedVersion,
        latestVersion,
        installedHash: currentHash,
        latestHash,
        updateAvailable,
        canOneClickUpdate,
        lastCheckedAt: now
      });
    }

    const remoteChannel = existing.channel;
    let sourceLabel = lock?.sourceLabel ?? existing.sourceLabel;
    let sourceUrl = lock?.sourceUrl ?? existing.sourceUrl;
    let sourceMeta = lock?.sourceMeta ?? existing.sourceMeta;
    const installedVersion = existing.installedVersion ?? currentVersion;
    let latestVersion = lock?.latestVersion ?? existing.latestVersion ?? installedVersion;
    let latestHash = lock?.latestHash ?? existing.latestHash ?? currentHash;
    let explicitUpdate: boolean | null =
      typeof lock?.updateAvailable === 'boolean' ? lock.updateAvailable : null;
    let canOneClickUpdate = canOneClickRemote(
      remoteSkillFetcher,
      remoteChannel,
      sourceUrl,
      sourceMeta
    );

    const input: RemoteSkillFetchInput = {
      slug: skill.slug,
      channel: remoteChannel,
      sourceLabel,
      ...(sourceUrl ? { sourceUrl } : {}),
      installedVersion,
      ...(sourceMeta ? { sourceMeta } : {})
    };
    const checkResult = await callRemoteCheck(remoteSkillFetcher, input);
    if (checkResult) {
      if (typeof checkResult.latestVersion === 'string' && checkResult.latestVersion.trim().length > 0) {
        latestVersion = checkResult.latestVersion.trim();
      }
      if (typeof checkResult.latestHash === 'string' && checkResult.latestHash.trim().length > 0) {
        latestHash = checkResult.latestHash.trim();
      } else {
        const content =
          typeof checkResult.latestContent === 'string'
            ? checkResult.latestContent
            : typeof checkResult.content === 'string'
              ? checkResult.content
              : undefined;
        if (content !== undefined) latestHash = sha256(content);
      }
      if (typeof checkResult.updateAvailable === 'boolean') {
        explicitUpdate = checkResult.updateAvailable;
      }
      if (checkResult.sourceLabel) sourceLabel = checkResult.sourceLabel;
      if (checkResult.sourceUrl) sourceUrl = checkResult.sourceUrl;
      canOneClickUpdate = canOneClickRemote(
        remoteSkillFetcher,
        remoteChannel,
        sourceUrl,
        sourceMeta
      );
    }
    const updateAvailable =
      explicitUpdate ??
      (latestVersion !== installedVersion ||
        (latestHash !== currentHash && latestHash.length > 0));
    return sourceStore.upsert(skill.slug, {
      channel: remoteChannel,
      sourceLabel,
      ...(sourceUrl ? { sourceUrl } : {}),
      installedVersion,
      latestVersion,
      installedHash: currentHash,
      latestHash,
      updateAvailable,
      canOneClickUpdate,
      ...(sourceMeta ? { sourceMeta } : {}),
      lastCheckedAt: now
    });
  };

  // Helper to avoid stale closure when lock detection upgrades a local record in place.
  function skillWithUpdated(slug: string): SkillEntryRecord {
    const skill = skills.getSkill(slug);
    if (skill) return skill;
    throw notFound(`Skill not found: ${slug}`);
  }

  const collectUpdates = async (
    refresh: boolean
  ): Promise<{
    readonly checkedAt: string;
    readonly items: Record<string, PublicSkillUpdateItem>;
    readonly jobs: readonly SkillUpdateJob[];
  }> => {
    const all = skills.listSkills();
    const items: Record<string, PublicSkillUpdateItem> = {};
    let latestCheckedAt: string | null = null;
    for (const skill of all) {
      const record = refresh
        ? await refreshSkillSource(skill)
        : ensureSkillSource(skill);
      items[skill.slug] = recordToPublicItem(record);
      if (record.lastCheckedAt && (!latestCheckedAt || record.lastCheckedAt > latestCheckedAt)) {
        latestCheckedAt = record.lastCheckedAt;
      }
    }
    return {
      checkedAt: refresh ? new Date().toISOString() : (latestCheckedAt ?? new Date().toISOString()),
      items,
      jobs: jobStore.list()
    };
  };

  const runJob = async (jobId: string): Promise<void> => {
    const job = jobStore.list().find((entry) => entry.id === jobId);
    if (!job) return;
    const startedAt = new Date().toISOString();
    jobStore.save({
      ...job,
      status: 'running',
      startedAt
    });
    try {
      const skill = skills.getSkill(job.slug);
      if (!skill) throw new Error(`Skill not found: ${job.slug}`);
      const record = ensureSkillSource(skill);
      if (record.channel === 'local_created') {
        throw new Error('工作台内本地创建的技能没有上游更新源');
      }
      if (record.channel === 'host_directory') {
        const sourceDir = record.sourceDir;
        if (!sourceDir) throw new Error('缺少本机来源目录，无法更新技能');
        const sourceMd = fs.readFileSync(path.join(sourceDir, 'SKILL.md'), 'utf8');
        const updatedSkill = skills.importHostSkill(sourceDir, { slug: job.slug });
        const updatedMd = readSkillMarkdown(updatedSkill);
        const hash = sha256(updatedMd || sourceMd);
        const version =
          extractVersionFromMarkdown(updatedMd || sourceMd) ?? hash.slice(0, 12);
        const now = new Date().toISOString();
        sourceStore.upsert(job.slug, {
          channel: 'host_directory',
          sourceLabel: record.sourceLabel || sourceDir,
          sourceDir,
          installedVersion: version,
          latestVersion: version,
          installedHash: hash,
          latestHash: sha256(sourceMd),
          updateAvailable: false,
          canOneClickUpdate: true,
          lastCheckedAt: now
        });
        jobStore.save({
          ...job,
          status: 'succeeded',
          channel: 'host_directory',
          sourceLabel: record.sourceLabel,
          previousVersion: record.installedVersion,
          latestVersion: version,
          message: `已从本机目录更新至 ${version}`,
          startedAt,
          finishedAt: now
        });
        return;
      }

      const input: RemoteSkillFetchInput = {
        slug: job.slug,
        channel: record.channel,
        sourceLabel: record.sourceLabel,
        ...(record.sourceUrl ? { sourceUrl: record.sourceUrl } : {}),
        ...(record.installedVersion ? { installedVersion: record.installedVersion } : {}),
        ...(record.sourceMeta ? { sourceMeta: record.sourceMeta } : {})
      };
      const fetched = await callRemoteFetch(remoteSkillFetcher, input);
      if (!fetched) throw new Error('远端技能源未返回可更新数据');
      let files: Record<string, string> | null = null;
      if (fetched.files && typeof fetched.files === 'object') {
        const entries = Object.entries(fetched.files).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string'
        );
        if (entries.length > 0) files = Object.fromEntries(entries);
      }
      const markdownContent =
        typeof fetched.latestContent === 'string'
          ? fetched.latestContent
          : typeof fetched.content === 'string'
            ? fetched.content
            : undefined;
      if (markdownContent !== undefined) {
        files = { ...(files ?? {}), 'SKILL.md': markdownContent };
      }
      if (!files || !files['SKILL.md']) {
        throw new Error('远端技能源未返回 SKILL.md 内容');
      }
      const updatedSkill = skills.upsertSkill({ slug: job.slug, files });
      const updatedMd = readSkillMarkdown(updatedSkill);
      const hash = sha256(updatedMd);
      const recordTargetVersion =
        record.latestVersion &&
        record.latestVersion !== record.installedVersion &&
        record.updateAvailable === true
          ? record.latestVersion
          : undefined;
      const version =
        fetched.latestVersion ??
        recordTargetVersion ??
        extractVersionFromMarkdown(updatedMd) ??
        hash.slice(0, 12);
      const now = new Date().toISOString();
      sourceStore.upsert(job.slug, {
        channel: record.channel,
        sourceLabel: fetched.sourceLabel ?? record.sourceLabel,
        ...(fetched.sourceUrl ?? record.sourceUrl
          ? { sourceUrl: fetched.sourceUrl ?? record.sourceUrl }
          : {}),
        installedVersion: version,
        latestVersion: version,
        installedHash: hash,
        latestHash: fetched.latestHash ?? record.latestHash ?? hash,
        updateAvailable: false,
        canOneClickUpdate: canOneClickRemote(
          remoteSkillFetcher,
          record.channel,
          fetched.sourceUrl ?? record.sourceUrl,
          record.sourceMeta
        ),
        ...(record.sourceMeta ? { sourceMeta: record.sourceMeta } : {}),
        lastCheckedAt: now
      });
      jobStore.save({
        ...job,
        status: 'succeeded',
        channel: record.channel,
        sourceLabel: fetched.sourceLabel ?? record.sourceLabel,
        previousVersion: record.installedVersion,
        latestVersion: version,
        message: `已更新至 ${version}`,
        startedAt,
        finishedAt: now
      });
    } catch (error) {
      const finishedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      const record = sourceStore.get(job.slug);
      jobStore.save({
        ...job,
        status: 'failed',
        ...(record
          ? {
              channel: record.channel,
              sourceLabel: record.sourceLabel,
              previousVersion: record.installedVersion
            }
          : {}),
        error: message,
        message: `更新失败：${message}`,
        startedAt,
        finishedAt
      });
    }
  };

  const scheduleJob = (job: SkillUpdateJob): void => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      jobChain = jobChain
        .then(() => runJob(job.id))
        .then(() => publishResources())
        .catch(() => {
          // Individual job failures are persisted by runJob.
        });
    }, 0);
    pendingTimers.add(timer);
  };

  const enqueueUpdateJob = (
    slug: string,
    batch: boolean,
    batchId?: string
  ): SkillUpdateJob => {
    const record = sourceStore.get(slug);
    const now = new Date().toISOString();
    const job: SkillUpdateJob = {
      id: `skill-job-${randomUUID()}`,
      slug,
      batch,
      ...(batchId ? { batchId } : {}),
      status: 'queued',
      ...(record
        ? {
            channel: record.channel,
            sourceLabel: record.sourceLabel,
            ...(record.installedVersion ? { previousVersion: record.installedVersion } : {}),
            ...(record.latestVersion ? { latestVersion: record.latestVersion } : {})
          }
        : {}),
      queuedAt: now
    };
    jobStore.save(job);
    publishResources();
    scheduleJob(job);
    return job;
  };

  const canonicalSkillSlugs = (slugs: readonly string[]): readonly string[] => {
    const result: string[] = [];
    for (const slug of slugs) {
      const skill = skills.getSkill(slug);
      if (!skill) throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
      if (!result.includes(skill.slug)) result.push(skill.slug);
    }
    return result;
  };

  return {
    name: 'skills',

    dispose(): void {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
    },

    register(app: FastifyInstance): void {
      app.get('/api/skills', async (request) => {
        if (isUiClientRequest(request)) {
          const includeArchived = parseIncludeArchivedQuery(request.query);
          const list = skills.listSkills();
          const filtered = includeArchived ? list : list.filter((skill) => skill.archived !== true);
          return wrapUiData(filtered.map((skill) => toUiSkillItem(skill)));
        }
        return { skills: skills.listSkills() };
      });

      app.get('/api/skills/updates', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const refreshRaw = query.refresh;
        let refresh = false;
        if (refreshRaw !== undefined && refreshRaw !== null && refreshRaw !== '') {
          if (refreshRaw === '1' || refreshRaw === 'true' || refreshRaw === 1 || refreshRaw === true) {
            refresh = true;
          } else if (
            refreshRaw === '0' ||
            refreshRaw === 'false' ||
            refreshRaw === 0 ||
            refreshRaw === false
          ) {
            refresh = false;
          } else {
            throw badRequest('refresh must be 0 or 1');
          }
        }
        const result = await collectUpdates(refresh);
        if (!isUiClientRequest(request)) return result;
        const items: Record<string, Record<string, unknown>> = {};
        for (const [slug, item] of Object.entries(result.items)) {
          const skill = skills.getSkill(slug);
          items[`skill:${slug}`] = {
            resourceId: `skill:${slug}`,
            name: skill?.name ?? slug,
            skillSlug: slug,
            installedVersion: item.installedVersion,
            latestVersion: item.latestVersion,
            status: item.updateAvailable ? 'update_available' : 'up_to_date',
            updateAvailable: item.updateAvailable,
            canOneClickUpdate: item.canOneClickUpdate,
            strategy: item.channel,
            strategyLabel: strategyLabelFor(item.channel),
            sourceLabel: item.sourceLabel,
            displayCommand: null,
            reason: null,
            checkedAt: item.lastCheckedAt ?? result.checkedAt
          };
        }
        const jobs: Record<string, Record<string, unknown>> = {};
        for (const job of result.jobs) jobs[job.id] = uiSkillJob(job);
        return wrapUiData({
          items,
          jobs,
          checkedAt: result.checkedAt,
          cached: !refresh
        });
      });

      app.post('/api/skills/updates/batch', async (request) => {
        const body = optionalRecord(request.body);
        let slugs: string[];
        const rawRequested =
          body.resourceIds !== undefined && body.resourceIds !== null
            ? body.resourceIds
            : body.slugs;
        if (rawRequested !== undefined && rawRequested !== null) {
          if (!Array.isArray(rawRequested)) {
            throw badRequest('resourceIds or slugs must be an array');
          }
          const requested: string[] = [];
          for (const entry of rawRequested) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('entries must be non-empty strings');
            }
            requested.push(stripSkillResourceId(entry));
          }
          slugs = [...canonicalSkillSlugs(requested)];
        } else {
          const all = skills.listSkills();
          const candidates: string[] = [];
          for (const skill of all) {
            const record = sourceStore.get(skill.slug) ?? ensureSkillSource(skill);
            if (
              record.channel !== 'local_created' &&
              record.updateAvailable === true &&
              record.canOneClickUpdate !== false
            ) {
              candidates.push(skill.slug);
            }
          }
          slugs = candidates;
        }
        if (slugs.length === 0) {
          return isUiClientRequest(request)
            ? wrapUiData({ jobs: [] })
            : { batchId: null, jobs: [] };
        }
        const batchId = `skill-batch-${randomUUID()}`;
        const jobs: SkillUpdateJob[] = [];
        for (const slug of slugs) {
          jobs.push(enqueueUpdateJob(slug, true, batchId));
        }
        if (isUiClientRequest(request)) {
          return wrapUiData({ jobs: jobs.map(uiSkillJob) });
        }
        return { batchId, jobs };
      });

      app.post('/api/skills/assign', async (request) => {
        const body = asRecord(request.body);
        const profileIds = normalizeProfileIds(
          body.profileIds ?? body.assignToProfileIds ?? body.roleIds,
          'profileIds'
        );
        const rawSlugs =
          body.slugs ?? body.skillSlugs ?? (typeof body.slug === 'string' ? [body.slug] : undefined);
        if (!rawSlugs) throw badRequest('slugs must be a non-empty array of skill slugs');
        const slugs = canonicalSkillSlugs(normalizeSlugList(rawSlugs, 'slugs'));
        validateProfileIds(profileIds);
        const mode = body.mode === 'replace' ? 'replace' : 'add';
        const updatedProfiles = assignSlugsToProfiles(profileIds, slugs, mode);
        return {
          assigned: updatedProfiles.map((profile) => ({
            profileId: profile.id,
            skillSlugs: profile.skillSlugs
          })),
          profiles: updatedProfiles,
          slugs,
          profileIds
        };
      });

      app.post('/api/skills/:slug/update', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const rawSlug = typeof params.slug === 'string' ? stripSkillResourceId(params.slug) : '';
        if (rawSlug.length === 0) throw badRequest('slug is required');
        const skill = skills.getSkill(rawSlug);
        if (!skill) throw notFound(`Skill not found: ${rawSlug}`, 'skill_not_found');
        ensureSkillSource(skill);
        const job = enqueueUpdateJob(skill.slug, false);
        if (isUiClientRequest(request)) return wrapUiData(uiSkillJob(job));
        return { job, jobs: [job] };
      });

      app.get('/api/skills/host-discovered', async () => {
        const discovered = skills.discoverHostSkills({ homeDir: hostHomeDir });
        const rows = discovered.map((item) => {
          const existing = skills.getSkill(item.slug);
          const snapshot = directorySnapshot(item.sourceDir);
          let status: 'new' | 'update_available' | 'already_up_to_date' = 'new';
          if (existing) {
            const installed = directorySnapshot(existing.sourceDir);
            status = installed.hash === snapshot.hash ? 'already_up_to_date' : 'update_available';
          }
          return {
            key: item.sourceDir,
            slug: item.slug,
            name: item.name,
            description: item.description,
            status,
            importable: true,
            sources: [skillSourceLabel(item.sourceDir)],
            fileCount: snapshot.fileCount
          };
        });
        return wrapUiData(rows);
      });

      app.post('/api/skills/import-host', async (request) => {
        const body = asRecord(request.body);
        if (!Array.isArray(body.keys)) {
          throw badRequest('keys must be an array of skill source directories');
        }
        const imported: Array<Record<string, unknown>> = [];
        for (const rawKey of body.keys) {
          if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
            throw badRequest('keys entries must be non-empty strings');
          }
          const sourceDir = path.resolve(rawKey.trim());
          const skill = skills.importHostSkill(sourceDir);
          recordSkillWrite(skill, { kind: 'host_import', sourceDir });
          syncSkillMetadata(skill, [skillSourceLabel(sourceDir)]);
          imported.push({ ...skill, resourceId: `skill:${skill.slug}` });
        }
        if (imported.length > 0) publishResources();
        return wrapUiData({ imported });
      });

      app.post('/api/skills/import-directory', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.directory !== 'string' || body.directory.trim().length === 0) {
          throw badRequest('directory must be a non-empty string');
        }
        if (body.directory.includes('\0')) {
          throw badRequest('directory must not contain NUL bytes');
        }
        const directory = path.resolve(body.directory.trim());
        let stat: fs.Stats;
        try {
          stat = fs.statSync(directory);
        } catch {
          throw badRequest(`Directory does not exist: ${directory}`, 'invalid_directory');
        }
        if (!stat.isDirectory()) {
          throw badRequest('directory must point to a directory', 'invalid_directory');
        }
        const sourceDirs: string[] = [];
        const directSkill = path.join(directory, 'SKILL.md');
        let hasDirectSkill = false;
        try {
          hasDirectSkill = fs.lstatSync(directSkill).isFile();
        } catch {
          hasDirectSkill = false;
        }
        if (hasDirectSkill) {
          sourceDirs.push(directory);
        } else {
          for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            const childDir = path.join(directory, entry.name);
            try {
              if (fs.lstatSync(path.join(childDir, 'SKILL.md')).isFile()) {
                sourceDirs.push(childDir);
              }
            } catch {
              // Skip directories without SKILL.md.
            }
          }
          sourceDirs.sort((a, b) => a.localeCompare(b));
        }
        const imported: Array<Record<string, unknown>> = [];
        for (const sourceDir of sourceDirs) {
          const skill = skills.importHostSkill(sourceDir);
          recordSkillWrite(skill, { kind: 'host_import', sourceDir });
          syncSkillMetadata(skill, [skillSourceLabel(sourceDir)]);
          imported.push({ ...skill, resourceId: `skill:${skill.slug}` });
        }
        if (imported.length > 0) publishResources();
        return wrapUiData({ imported });
      });

      app.get('/api/skills/:slug/package', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = slugParam(params.slug);
        if (slug.length === 0) throw badRequest('slug is required');
        const skill = skills.getSkill(slug);
        if (!skill) throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
        return wrapUiData(readSkillPackage(skills, skill.slug));
      });

      app.get('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = slugParam(params.slug);
        if (slug.length === 0) throw badRequest('slug is required');
        const skill = skills.getSkill(slug);
        if (!skill) throw notFound(`Skill not found: ${slug}`);
        if (isUiClientRequest(request)) {
          return wrapUiData({ ...toUiSkillItem(skill), content: readSkillMarkdown(skill) });
        }
        return { skill, content: readSkillMarkdown(skill) };
      });

      app.post('/api/skills', async (request) => {
        const body = asRecord(request.body);
        if (body.slug !== undefined && typeof body.slug !== 'string') {
          throw badRequest('slug must be a string');
        }
        const assignIds = normalizeProfileIds(
          body.assignToProfileIds ?? body.profileIds,
          'assignToProfileIds'
        );
        validateProfileIds(assignIds);
        const rawPackage =
          typeof body.package === 'object' && body.package !== null && !Array.isArray(body.package)
            ? (body.package as Record<string, unknown>)
            : null;
        const packageFiles = rawPackage ? normalizePackageInputFiles(rawPackage.files) : null;
        let content: string;
        let files: Record<string, string | Uint8Array>;
        if (packageFiles) {
          files = packageFiles;
          const skillMd = files['SKILL.md'];
          content = typeof skillMd === 'string' ? skillMd : '';
        } else {
          content = resolveSkillMarkdown(body);
          const extraFiles = normalizeExtraFiles(body.extraFiles);
          files = {
            'SKILL.md': content,
            ...(extraFiles ?? {})
          };
        }
        const skillSlugInput =
          typeof body.slug === 'string' && body.slug.trim().length > 0
            ? body.slug.trim()
            : undefined;
        const existingForCreate = skillSlugInput ? skills.getSkill(skillSlugInput) : null;
        const frontmatterMeta = extractNameDescriptionFromMarkdown(content);
        const parsedDescription =
          frontmatterMeta.description ??
          (typeof body.description === 'string' ? body.description.trim() : '');
        const existingMeta = existingForCreate?.metadata ?? {};
        const configuredSources = configuredSourcesOf(body.configuration);
        const existingSources = Array.isArray(existingMeta.sources)
          ? existingMeta.sources.filter((entry): entry is string => typeof entry === 'string')
          : [];
        const skill = skills.upsertSkill({
          ...(skillSlugInput ? { slug: skillSlugInput } : {}),
          files,
          metadata: {
            ...existingMeta,
            ...(parsedDescription ? { description: parsedDescription } : {}),
            sources: configuredSources !== undefined ? [...configuredSources] : existingSources
          }
        });
        recordSkillWrite(skill, { kind: 'created' });
        publishResources();
        const assignedProfiles = assignSlugsToProfiles(assignIds, [skill.slug]);
        if (isUiClientRequest(request)) {
          return wrapUiData(toUiSkillItem(skill));
        }
        return {
          skill,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });

      const updateSkill = async (
        request: { readonly body?: unknown; readonly headers?: Record<string, unknown> },
        rawSlug: string | undefined,
        viaPackageRoute: boolean
      ) => {
        const slug = slugParam(rawSlug);
        if (slug.length === 0) throw badRequest('slug is required');
        const body = asRecord(request.body);
        const assignIds = normalizeProfileIds(
          body.assignToProfileIds ?? body.profileIds,
          'assignToProfileIds'
        );
        validateProfileIds(assignIds);
        const existing = skills.getSkill(slug);
        if (viaPackageRoute && !existing) {
          throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
        }
        const expectedRevision = parseExpectedRevision(body.expectedRevision);
        if (expectedRevision !== undefined) {
          const currentRevision = existing ? (existing.revision ?? 1) : 0;
          if (expectedRevision !== currentRevision) {
            throw conflict(
              `Skill revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
              'revision_conflict'
            );
          }
        }
        const rawPackage =
          typeof body.package === 'object' && body.package !== null && !Array.isArray(body.package)
            ? (body.package as Record<string, unknown>)
            : null;
        if (viaPackageRoute && !rawPackage) throw badRequest('package is required');
        const packageFiles = rawPackage ? normalizePackageInputFiles(rawPackage.files) : null;
        if (viaPackageRoute && !packageFiles) {
          throw badRequest('package.files must be a non-empty array');
        }
        let files: Record<string, string | Uint8Array>;
        let content: string;
        if (packageFiles) {
          files = packageFiles;
          const skillMd = files['SKILL.md'];
          content = typeof skillMd === 'string' ? skillMd : '';
        } else {
          const existingContent = existing ? readSkillMarkdown(existing) : undefined;
          content = resolveSkillMarkdown(body, existingContent);
          const extraFiles = normalizeExtraFiles(body.extraFiles);
          files = {
            'SKILL.md': content,
            ...(extraFiles ?? {})
          };
        }
        const existingMeta = existing?.metadata ?? {};
        const parsedDescription =
          extractNameDescriptionFromMarkdown(content).description ??
          (typeof body.description === 'string' ? body.description.trim() : '');
        const configuredSources = configuredSourcesOf(body.configuration);
        const existingSources = Array.isArray(existingMeta.sources)
          ? existingMeta.sources.filter((entry): entry is string => typeof entry === 'string')
          : [];
        const skill = (() => {
          try {
            return skills.upsertSkill(
              {
                slug,
                files,
                metadata: {
                  ...existingMeta,
                  ...(parsedDescription ? { description: parsedDescription } : {}),
                  sources: configuredSources !== undefined ? [...configuredSources] : existingSources
                }
              },
              expectedRevision !== undefined ? { expectedRevision } : undefined
            );
          } catch (error) {
            return mapRevisionConflict(error);
          }
        })();
        recordSkillWrite(skill, { kind: 'edited' });
        publishResources();
        const assignedProfiles = assignSlugsToProfiles(assignIds, [skill.slug]);
        if (viaPackageRoute || isUiClientRequest({ headers: request.headers ?? {} })) {
          return wrapUiData(toUiSkillItem(skill));
        }
        return {
          skill,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      };

      app.put('/api/skills/:slug/package', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        return updateSkill(request, params.slug, true);
      });

      app.put('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        return updateSkill(request, params.slug, false);
      });

      for (const action of ['archive', 'unarchive'] as const) {
        app.post(`/api/skills/:slug/${action}`, async (request) => {
          const params = (request.params ?? {}) as { slug?: string };
          const slug = slugParam(params.slug);
          if (slug.length === 0) throw badRequest('slug is required');
          const existing = skills.getSkill(slug);
          if (!existing) throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
          const body = optionalRecord(request.body);
          const expectedRevision = parseExpectedRevision(body.expectedRevision);
          const updated = (() => {
            try {
              return skills.setArchived(
                slug,
                action === 'archive',
                expectedRevision !== undefined ? { expectedRevision } : undefined
              );
            } catch (error) {
              return mapRevisionConflict(error);
            }
          })();
          publishResources();
          return isUiClientRequest(request)
            ? wrapUiData(toUiSkillItem(updated))
            : { ...updated, resourceId: `skill:${updated.slug}` };
        });
      }

      app.delete('/api/skills/:slug', async (request) => {
        const params = (request.params ?? {}) as { slug?: string };
        const slug = slugParam(params.slug);
        if (slug.length === 0) throw badRequest('slug is required');
        if (isUiClientRequest(request)) {
          const skill = skills.getSkill(slug);
          if (!skill) throw notFound(`Skill not found: ${slug}`, 'skill_not_found');
          skills.removeSkill(skill.slug);
          sourceStore.remove(skill.slug);
          publishResources();
          return wrapUiData({
            deleted: true,
            slug: skill.slug,
            resourceId: `skill:${skill.slug}`
          });
        }
        const removed = skills.removeSkill(slug);
        if (removed) {
          sourceStore.remove(slug);
          publishResources();
        }
        return { removed, slug };
      });

      app.get('/api/skills-host/discover', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        const directories = queryValues(query.directories);
        const homeDir =
          typeof query.homeDir === 'string' && query.homeDir.trim().length > 0
            ? query.homeDir.trim()
            : undefined;
        const homeDirProvided = Array.isArray(query.homeDir)
          ? query.homeDir.some((entry) => typeof entry === 'string' && entry.trim().length > 0)
          : homeDir !== undefined;
        if (
          request.accessContext?.authMode !== 'local_loopback' &&
          (directories.length > 0 || homeDirProvided)
        ) {
          throw forbidden(
            'Custom host discovery paths require local loopback access',
            'local_owner_required'
          );
        }
        const discovered =
          directories.length > 0
            ? skills.discoverHostSkills({ directories })
            : homeDir !== undefined
              ? skills.discoverHostSkills({ homeDir })
              : skills.discoverHostSkills({ homeDir: hostHomeDir });
        return { skills: discovered };
      });

      app.post('/api/skills-host/import', async (request) => {
        const body = asRecord(request.body);
        if (!Array.isArray(body.sourceDirs) || body.sourceDirs.length === 0) {
          throw badRequest('sourceDirs must be a non-empty array of directory paths');
        }
        const sourceDirs: string[] = [];
        for (const entry of body.sourceDirs) {
          if (typeof entry !== 'string' || entry.trim().length === 0) {
            throw badRequest('sourceDirs entries must be non-empty strings');
          }
          sourceDirs.push(entry);
        }
        const assignIds = normalizeProfileIds(
          body.assignToProfileIds ?? body.profileIds,
          'assignToProfileIds'
        );
        validateProfileIds(assignIds);
        const imported = sourceDirs.map((sourceDir) => {
          const resolvedSourceDir = path.resolve(sourceDir);
          const skill = skills.importHostSkill(resolvedSourceDir);
          recordSkillWrite(skill, { kind: 'host_import', sourceDir: resolvedSourceDir });
          syncSkillMetadata(skill, [skillSourceLabel(resolvedSourceDir)]);
          return skill;
        });
        if (imported.length > 0) publishResources();
        const assignedProfiles = assignSlugsToProfiles(
          assignIds,
          imported.map((skill) => skill.slug)
        );
        return {
          imported,
          ...(assignIds.length > 0 ? { assignedProfileIds: assignIds, assignedProfiles } : {})
        };
      });
    }
  };
}

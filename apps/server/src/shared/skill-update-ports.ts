import { createHash } from 'node:crypto';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic0600 } from './atomic-json.js';

export type SkillSourceChannel =
  | 'github'
  | 'well_known'
  | 'host_directory'
  | 'local_created';

export interface SkillSourceRecord {
  readonly slug: string;
  readonly channel: SkillSourceChannel;
  readonly sourceLabel: string;
  readonly sourceDir?: string;
  readonly sourceUrl?: string;
  readonly installedVersion?: string;
  readonly latestVersion?: string;
  readonly installedHash?: string;
  readonly latestHash?: string;
  readonly updateAvailable?: boolean;
  readonly canOneClickUpdate?: boolean;
  readonly lastCheckedAt?: string;
  readonly updatedAt?: string;
  readonly sourceMeta?: Readonly<Record<string, unknown>>;
}

export interface RemoteSkillFetchInput {
  readonly slug: string;
  readonly channel: 'github' | 'well_known';
  readonly sourceLabel: string;
  readonly sourceUrl?: string;
  readonly installedVersion?: string;
  readonly sourceMeta?: Readonly<Record<string, unknown>>;
}

export interface RemoteSkillFetchResult {
  readonly latestVersion?: string;
  readonly latestHash?: string;
  readonly latestContent?: string;
  readonly content?: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly updateAvailable?: boolean;
  readonly sourceLabel?: string;
  readonly sourceUrl?: string;
}

export interface RemoteSkillFetcherPort {
  check?(
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> | RemoteSkillFetchResult | null;
  checkUpdate?(
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> | RemoteSkillFetchResult | null;
  fetch?(
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> | RemoteSkillFetchResult | null;
  fetchUpdate?(
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> | RemoteSkillFetchResult | null;
  update?(
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> | RemoteSkillFetchResult | null;
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function extractFrontmatterVersion(markdown: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown.replace(/^\uFEFF/, ''));
  if (!match?.[1]) return undefined;
  const versionMatch = /^\s*version\s*:\s*["']?([^\s"'#]+)["']?\s*$/m.exec(match[1]);
  return versionMatch?.[1]?.trim() || undefined;
}

function parseGithubOwnerRepo(raw: string): { readonly owner: string; readonly repo: string } | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const cleaned = trimmed.replace(/^github:/i, '');
  if (/^(?:https?:)?\/\//i.test(cleaned)) {
    try {
      const url = new URL(cleaned.startsWith('//') ? `https:${cleaned}` : cleaned);
      const host = url.hostname.toLowerCase();
      if (host !== 'github.com' && host !== 'www.github.com' && host !== 'raw.githubusercontent.com') {
        return null;
      }
      const segments = url.pathname
        .replace(/^\/+/, '')
        .split('/')
        .filter((segment) => segment.length > 0)
        .map((segment) => decodeURIComponent(segment));
      if (segments.length < 2) return null;
      const owner = segments[0]!;
      const repo = segments[1]!.replace(/\.git$/i, '');
      return owner.length > 0 && repo.length > 0 ? { owner, repo } : null;
    } catch {
      return null;
    }
  }
  const normalized = cleaned.replace(/^\/+|\/+$/g, '');
  const segments = normalized.split('/');
  if (segments.length < 2) return null;
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, '');
  return owner.length > 0 && repo.length > 0 ? { owner, repo } : null;
}

function resolveGithubOwnerRepo(input: RemoteSkillFetchInput): { owner: string; repo: string } | null {
  const sourceMeta = input.sourceMeta ?? {};
  for (const key of ['source', 'sourceUrl', 'url', 'repository', 'repo']) {
    const value = sourceMeta[key];
    if (typeof value === 'string') {
      const parsed = parseGithubOwnerRepo(value);
      if (parsed) return parsed;
    }
  }
  if (typeof input.sourceUrl === 'string') {
    const parsed = parseGithubOwnerRepo(input.sourceUrl);
    if (parsed) return parsed;
  }
  return null;
}

function resolveGithubSkillPaths(input: RemoteSkillFetchInput): readonly string[] {
  const sourceMeta = input.sourceMeta ?? {};
  const rawPath = [sourceMeta.skillPath, sourceMeta.path, sourceMeta.relativePath].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  );
  if (rawPath) {
    const normalized = rawPath
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.?\//, '');
    if (normalized.length > 0) {
      if (/SKILL\.md$/i.test(normalized)) return [normalized];
      const directory = normalized.replace(/\/+$/g, '');
      return [`${directory}/SKILL.md`];
    }
  }
  return [`skills/${input.slug}/SKILL.md`, 'SKILL.md'];
}

function resolveRemoteSkillUrls(input: RemoteSkillFetchInput): readonly string[] {
  if (input.channel === 'github') {
    const ownerRepo = resolveGithubOwnerRepo(input);
    if (!ownerRepo) return [];
    return resolveGithubSkillPaths(input).map((skillPath) => {
      const encodedPath = skillPath
        .split('/')
        .filter((segment) => segment.length > 0)
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      return `https://raw.githubusercontent.com/${encodeURIComponent(ownerRepo.owner)}/${encodeURIComponent(ownerRepo.repo)}/HEAD/${encodedPath}`;
    });
  }
  const sourceMeta = input.sourceMeta ?? {};
  const rawUrlCandidates = [input.sourceUrl, sourceMeta.sourceUrl, sourceMeta.url, sourceMeta.source];
  for (const rawUrl of rawUrlCandidates) {
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) continue;
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol !== 'https:') continue;
      if (parsed.pathname.toLowerCase().endsWith('.md')) return [parsed.href];
      const basePath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/g, '');
      return [
        `${parsed.origin}${basePath}/.well-known/skills/${encodeURIComponent(input.slug)}/SKILL.md`
      ];
    } catch {
      // Try the next candidate URL.
    }
  }
  return [];
}

export function createHttpRemoteSkillFetcher(options: {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
} = {}): RemoteSkillFetcherPort {
  const timeoutMs = options.timeoutMs ?? 6_000;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const fetchSkill = async (
    input: RemoteSkillFetchInput
  ): Promise<RemoteSkillFetchResult | null> => {
    const urls = resolveRemoteSkillUrls(input);
    if (urls.length === 0) return null;
    for (const url of urls) {
      try {
        const signal =
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(timeoutMs)
            : undefined;
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1' },
          ...(signal ? { signal } : {})
        });
        if (!response) continue;
        if (typeof response.status === 'number' && response.status !== 200) continue;
        if (response.ok === false) continue;
        const markdown = await response.text();
        if (typeof markdown !== 'string' || markdown.trim().length === 0) continue;
        const latestHash = sha256Hex(markdown);
        const latestVersion = extractFrontmatterVersion(markdown) ?? latestHash.slice(0, 12);
        return {
          content: markdown,
          latestContent: markdown,
          latestHash,
          latestVersion
        };
      } catch {
        // Network failures degrade gracefully to null.
      }
    }
    return null;
  };

  return {
    check: fetchSkill,
    checkUpdate: fetchSkill,
    fetch: fetchSkill,
    fetchUpdate: fetchSkill,
    update: fetchSkill
  };
}

export interface SkillSourceStore {
  get(slug: string): SkillSourceRecord | null;
  list(): readonly SkillSourceRecord[];
  upsert(slug: string, patch: Partial<Omit<SkillSourceRecord, 'slug'>>): SkillSourceRecord;
  remove(slug: string): boolean;
  filePath(): string;
}

const CHANNELS: readonly SkillSourceChannel[] = [
  'github',
  'well_known',
  'host_directory',
  'local_created'
];

function isChannel(value: unknown): value is SkillSourceChannel {
  return typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
}

function normalizeRecord(slug: string, raw: unknown): SkillSourceRecord | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const channel = isChannel(record.channel) ? record.channel : 'local_created';
  const sourceLabel =
    typeof record.sourceLabel === 'string' && record.sourceLabel.trim().length > 0
      ? record.sourceLabel.trim()
      : channel;
  return {
    slug,
    channel,
    sourceLabel,
    ...(typeof record.sourceDir === 'string' ? { sourceDir: record.sourceDir } : {}),
    ...(typeof record.sourceUrl === 'string' ? { sourceUrl: record.sourceUrl } : {}),
    ...(typeof record.installedVersion === 'string'
      ? { installedVersion: record.installedVersion }
      : {}),
    ...(typeof record.latestVersion === 'string'
      ? { latestVersion: record.latestVersion }
      : {}),
    ...(typeof record.installedHash === 'string'
      ? { installedHash: record.installedHash }
      : {}),
    ...(typeof record.latestHash === 'string' ? { latestHash: record.latestHash } : {}),
    ...(typeof record.updateAvailable === 'boolean'
      ? { updateAvailable: record.updateAvailable }
      : {}),
    ...(typeof record.canOneClickUpdate === 'boolean'
      ? { canOneClickUpdate: record.canOneClickUpdate }
      : {}),
    ...(typeof record.lastCheckedAt === 'string'
      ? { lastCheckedAt: record.lastCheckedAt }
      : {}),
    ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {}),
    ...(typeof record.sourceMeta === 'object' &&
    record.sourceMeta !== null &&
    !Array.isArray(record.sourceMeta)
      ? { sourceMeta: record.sourceMeta as Record<string, unknown> }
      : {})
  };
}

export function createSkillSourceStore(dataDir: string): SkillSourceStore {
  const filePath = path.join(path.resolve(dataDir), 'l4', 'skill-sources.json');
  const loaded = readJsonFile<{ readonly sources?: Record<string, unknown> } | null>(
    filePath,
    null
  );
  const sources: Record<string, SkillSourceRecord> = {};
  if (loaded?.sources && typeof loaded.sources === 'object') {
    for (const [slug, raw] of Object.entries(loaded.sources)) {
      const normalized = normalizeRecord(slug, raw);
      if (normalized) sources[slug] = normalized;
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, { version: 1, sources });
  };

  return {
    get(slug: string): SkillSourceRecord | null {
      return sources[slug] ?? null;
    },
    list(): readonly SkillSourceRecord[] {
      return Object.values(sources)
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.slug.localeCompare(b.slug));
    },
    upsert(
      slug: string,
      patch: Partial<Omit<SkillSourceRecord, 'slug'>>
    ): SkillSourceRecord {
      const existing = sources[slug];
      const merged: Record<string, unknown> = {
        ...(existing ?? {}),
        ...patch,
        slug,
        updatedAt: new Date().toISOString()
      };
      const normalized = normalizeRecord(slug, merged);
      if (!normalized) throw new Error(`Unable to normalize skill source record for ${slug}`);
      sources[slug] = normalized;
      save();
      return { ...normalized };
    },
    remove(slug: string): boolean {
      if (!Object.hasOwn(sources, slug)) return false;
      delete sources[slug];
      save();
      return true;
    },
    filePath(): string {
      return filePath;
    }
  };
}

export interface SkillUpdateJob {
  readonly id: string;
  readonly slug: string;
  readonly batch: boolean;
  readonly batchId?: string;
  readonly status: 'queued' | 'running' | 'succeeded' | 'failed';
  readonly channel?: SkillSourceChannel;
  readonly sourceLabel?: string;
  readonly previousVersion?: string;
  readonly latestVersion?: string;
  readonly message?: string;
  readonly error?: string;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface SkillUpdateJobStore {
  list(): readonly SkillUpdateJob[];
  save(job: SkillUpdateJob): void;
  filePath(): string;
}

export function createSkillUpdateJobStore(dataDir: string): SkillUpdateJobStore {
  const filePath = path.join(path.resolve(dataDir), 'l4', 'skill-update-jobs.json');
  const loaded = readJsonFile<{ readonly jobs?: unknown[] } | null>(filePath, null);
  const jobs: SkillUpdateJob[] = [];
  if (Array.isArray(loaded?.jobs)) {
    for (const raw of loaded.jobs) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const record = raw as Record<string, unknown>;
      if (
        typeof record.id !== 'string' ||
        typeof record.slug !== 'string' ||
        typeof record.status !== 'string'
      ) {
        continue;
      }
      jobs.push({
        id: record.id,
        slug: record.slug,
        batch: record.batch === true,
        ...(typeof record.batchId === 'string' ? { batchId: record.batchId } : {}),
        status: record.status as SkillUpdateJob['status'],
        ...(isChannel(record.channel) ? { channel: record.channel } : {}),
        ...(typeof record.sourceLabel === 'string'
          ? { sourceLabel: record.sourceLabel }
          : {}),
        ...(typeof record.previousVersion === 'string'
          ? { previousVersion: record.previousVersion }
          : {}),
        ...(typeof record.latestVersion === 'string'
          ? { latestVersion: record.latestVersion }
          : {}),
        ...(typeof record.message === 'string' ? { message: record.message } : {}),
        ...(typeof record.error === 'string' ? { error: record.error } : {}),
        queuedAt: typeof record.queuedAt === 'string' ? record.queuedAt : new Date().toISOString(),
        ...(typeof record.startedAt === 'string' ? { startedAt: record.startedAt } : {}),
        ...(typeof record.finishedAt === 'string' ? { finishedAt: record.finishedAt } : {})
      });
    }
  }

  const save = (): void => {
    writeJsonAtomic0600(filePath, { version: 20260901, jobs });
  };

  return {
    list(): readonly SkillUpdateJob[] {
      return [...jobs].sort((a, b) => b.queuedAt.localeCompare(a.queuedAt));
    },
    save(job: SkillUpdateJob): void {
      const index = jobs.findIndex((entry) => entry.id === job.id);
      if (index >= 0) jobs[index] = job;
      else jobs.unshift(job);
      if (jobs.length > 200) jobs.splice(200);
      save();
    },
    filePath(): string {
      return filePath;
    }
  };
}

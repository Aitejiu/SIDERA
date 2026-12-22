import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAlias, parseDocument, visit } from 'yaml';
import {
  AgentNotFoundError,
  AgentRevisionConflictError,
  AgentValidationError,
  type AssetListOptions,
  type AssetMutationOptions,
  type DiscoverHostSkillsOptions,
  type DiscoveredHostSkill,
  type SkillEntryRecord,
  type SkillRegistry,
  type UpsertSkillInput
} from '../contracts/index.js';

export const MAX_SKILL_FRONTMATTER_BYTES = 16 * 1024;

const SKIPPED_ENTRIES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  '.DS_Store'
]);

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
      // Ignore cleanup failure when temp file was not created.
    }
    throw err;
  }
}

export function normalizeSkillSlug(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new AgentValidationError('Skill slug/name must be non-empty');
  }
  let slug = trimmed
    .toLowerCase()
    .replace(/::/g, '--')
    .replace(/[^a-z0-9-]+/g, '-');
  slug = slug.replace(/-{3,}/g, '--').replace(/^-+|-+$/g, '');
  if (slug.length === 0 || slug.includes('..')) {
    throw new AgentValidationError(`Invalid skill slug/name: ${JSON.stringify(raw)}`);
  }
  return slug;
}

export interface ParsedSkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly frontmatterBytes: number;
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const firstLineEnd = normalized.indexOf('\n');
  if (firstLineEnd === -1 || normalized.slice(0, firstLineEnd).trim() !== '---') {
    throw new AgentValidationError('SKILL.md must start with a YAML frontmatter block');
  }
  const rest = normalized.slice(firstLineEnd + 1);
  const lines = rest.split(/\r?\n/);
  const frontmatterLines: string[] = [];
  let frontmatterBytes = 0;
  let closed = false;
  for (const line of lines) {
    if (line.trim() === '---') {
      closed = true;
      break;
    }
    frontmatterLines.push(line);
    frontmatterBytes += Buffer.byteLength(`${line}\n`, 'utf8');
    if (frontmatterBytes > MAX_SKILL_FRONTMATTER_BYTES) {
      throw new AgentValidationError(
        `SKILL.md frontmatter exceeds ${MAX_SKILL_FRONTMATTER_BYTES} bytes`
      );
    }
  }
  if (!closed) {
    throw new AgentValidationError('SKILL.md frontmatter is missing a closing --- fence');
  }
  const frontmatter = frontmatterLines.join('\n');
  const doc = parseDocument(frontmatter, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) {
    throw new AgentValidationError(
      `Invalid SKILL.md YAML frontmatter: ${doc.errors[0]?.message ?? 'parse error'}`
    );
  }
  let hasAlias = false;
  visit(doc, {
    Alias() {
      hasAlias = true;
    }
  });
  if (hasAlias) {
    throw new AgentValidationError('YAML aliases are not allowed in SKILL.md frontmatter');
  }
  let parsed: unknown;
  try {
    parsed = doc.toJS();
  } catch (err) {
    throw new AgentValidationError('Failed to decode SKILL.md YAML frontmatter', { cause: err });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new AgentValidationError('SKILL.md frontmatter must be a YAML mapping');
  }
  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const description = typeof record.description === 'string' ? record.description.trim() : '';
  if (name.length === 0) {
    throw new AgentValidationError('SKILL.md frontmatter requires a non-empty "name"');
  }
  if (description.length === 0) {
    throw new AgentValidationError('SKILL.md frontmatter requires a non-empty "description"');
  }
  return { name, description, frontmatterBytes };
}

function normalizeRelativeFilePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.includes('\0')) {
    throw new AgentValidationError(`Invalid skill file path: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.includes('\\') || path.isAbsolute(rawPath)) {
    throw new AgentValidationError(`Skill file path must be relative POSIX path: ${rawPath}`);
  }
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new AgentValidationError(`Skill file path escapes or is malformed: ${rawPath}`);
  }
  if (segments.some((segment) => SKIPPED_ENTRIES.has(segment))) {
    throw new AgentValidationError(`Skill file path contains skipped segment: ${rawPath}`);
  }
  return segments.join('/');
}

function collectFilesInput(input: UpsertSkillInput['files']): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const add = (rawPath: string, content: string | Uint8Array): void => {
    const normalized = normalizeRelativeFilePath(rawPath);
    if (files.has(normalized)) {
      throw new AgentValidationError(`Duplicate skill file path: ${normalized}`);
    }
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    files.set(normalized, buffer);
  };
  if (Array.isArray(input)) {
    for (const entry of input) {
      add(entry.path, entry.content);
    }
  } else {
    for (const [entryPath, content] of Object.entries(input)) {
      add(entryPath, content);
    }
  }
  if (!files.has('SKILL.md')) {
    throw new AgentValidationError('Skill files must include a top-level SKILL.md');
  }
  return files;
}

function readSkillMdFromDir(dirPath: string): { name: string; description: string } {
  const skillMdPath = path.join(dirPath, 'SKILL.md');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(skillMdPath);
  } catch (err) {
    throw new AgentValidationError(`Directory does not contain SKILL.md: ${dirPath}`, {
      cause: err
    });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new AgentValidationError(`SKILL.md must be a regular non-symlink file: ${skillMdPath}`);
  }
  const markdown = fs.readFileSync(skillMdPath, 'utf8');
  return parseSkillFrontmatter(markdown);
}

function collectDirectoryFiles(
  rootDir: string,
  currentDir: string,
  out: Map<string, Buffer>
): void {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (SKIPPED_ENTRIES.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
    const stat = fs.lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new AgentValidationError(`Symlinks are not allowed in skill directories: ${rel}`);
    }
    if (stat.isDirectory()) {
      collectDirectoryFiles(rootDir, fullPath, out);
    } else if (stat.isFile()) {
      normalizeRelativeFilePath(rel);
      out.set(rel, fs.readFileSync(fullPath));
    }
  }
}

export function defaultHostSkillDirectories(homeDir?: string): readonly string[] {
  const home = path.resolve(homeDir ?? os.homedir());
  return [
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.gemini', 'antigravity-cli', 'skills'),
    path.join(home, '.gemini', 'config', 'skills'),
    path.join(home, '.config', 'opencode', 'skills')
  ];
}

export function discoverHostSkills(
  options: DiscoverHostSkillsOptions = {}
): readonly DiscoveredHostSkill[] {
  const roots = options.directories ?? defaultHostSkillDirectories(options.homeDir);
  const discovered: DiscoveredHostSkill[] = [];
  for (const root of roots) {
    const rootDir = path.resolve(root);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw err;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIPPED_ENTRIES.has(entry.name)) continue;
      const dirPath = path.join(rootDir, entry.name);
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(dirPath);
      } catch {
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const skillMdPath = path.join(dirPath, 'SKILL.md');
      let skillStat: fs.Stats;
      try {
        skillStat = fs.lstatSync(skillMdPath);
      } catch {
        continue;
      }
      if (skillStat.isSymbolicLink() || !skillStat.isFile()) continue;
      try {
        const markdown = fs.readFileSync(skillMdPath, 'utf8');
        const parsed = parseSkillFrontmatter(markdown);
        discovered.push({
          slug: normalizeSkillSlug(parsed.name),
          name: parsed.name,
          description: parsed.description,
          sourceDir: dirPath,
          skillMdPath,
          rootDir
        });
      } catch {
        // Ignore malformed host skills during discovery.
      }
    }
  }
  return discovered;
}

interface ExternalSkillIndexEntry {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceDir: string;
  readonly registeredAt: string;
}

interface SkillMetaEntry {
  readonly archived?: boolean;
  readonly revision: number;
  readonly registeredAt: string;
  readonly updatedAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SkillIndexData {
  readonly entries: Record<string, ExternalSkillIndexEntry>;
  readonly meta: Record<string, SkillMetaEntry>;
}

function checkRevision(
  entity: string,
  id: string,
  existingRevision: number | undefined,
  options?: AssetMutationOptions
): number {
  const currentRevision = existingRevision === undefined ? 0 : existingRevision;
  if (options?.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
    throw new AgentRevisionConflictError(entity, id, options.expectedRevision, currentRevision);
  }
  return currentRevision;
}

function cloneMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined
): Readonly<Record<string, unknown>> | undefined {
  return metadata !== undefined ? { ...metadata } : undefined;
}

export function createSkillRegistry(dataDir: string): SkillRegistry {
  if (!dataDir || dataDir.includes('\0')) {
    throw new AgentValidationError('Skill registry dataDir must be a non-empty path without NUL bytes');
  }
  const rootDir = path.resolve(dataDir);
  const skillsRoot = path.join(rootDir, 'skills');
  const indexFile = path.join(rootDir, 'skills-index.json');

  const loadIndex = (): SkillIndexData => {
    let raw: string;
    try {
      raw = fs.readFileSync(indexFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { entries: {}, meta: {} };
      }
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as {
        entries?: Record<string, ExternalSkillIndexEntry>;
        meta?: Record<string, SkillMetaEntry>;
      };
      const entries =
        parsed.entries && typeof parsed.entries === 'object' ? { ...parsed.entries } : {};
      const meta: Record<string, SkillMetaEntry> = {};
      if (parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)) {
        for (const [slug, entry] of Object.entries(parsed.meta)) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            meta[slug] = { ...entry };
          }
        }
      }
      return { entries, meta };
    } catch (err) {
      throw new AgentValidationError('Failed to parse skills-index.json', { cause: err });
    }
  };

  const saveIndex = (index: SkillIndexData): void => {
    const payload = {
      version: 1,
      entries: index.entries,
      ...(Object.keys(index.meta).length > 0 ? { meta: index.meta } : {})
    };
    atomicWrite0600(indexFile, `${JSON.stringify(payload, null, 2)}\n`);
  };

  const readManagedSkill = (
    slug: string,
    metaMap?: Record<string, SkillMetaEntry>
  ): SkillEntryRecord | null => {
    const normalized = normalizeSkillSlug(slug);
    const dir = path.join(skillsRoot, normalized);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    let meta: { name: string; description: string };
    try {
      meta = readSkillMdFromDir(dir);
    } catch {
      return null;
    }
    const stored = (metaMap ?? loadIndex().meta)[normalized];
    const fallbackTime = stat.mtime.toISOString();
    return {
      slug: normalized,
      name: meta.name,
      description: meta.description,
      sourceDir: dir,
      source: 'managed',
      archived: stored?.archived === true,
      revision: stored?.revision ?? 1,
      registeredAt: stored?.registeredAt ?? fallbackTime,
      updatedAt: stored?.updatedAt ?? stored?.registeredAt ?? fallbackTime,
      ...(stored?.metadata !== undefined ? { metadata: { ...stored.metadata } } : {})
    };
  };

  const buildExternalRecord = (
    entry: ExternalSkillIndexEntry,
    meta: SkillMetaEntry | undefined
  ): SkillEntryRecord => ({
    ...entry,
    source: 'external',
    archived: meta?.archived === true,
    revision: meta?.revision ?? 1,
    registeredAt: meta?.registeredAt ?? entry.registeredAt,
    updatedAt: meta?.updatedAt ?? meta?.registeredAt ?? entry.registeredAt,
    ...(meta?.metadata !== undefined ? { metadata: { ...meta.metadata } } : {})
  });

  const nextSkillMeta = (
    existing: SkillMetaEntry | undefined,
    now: string
  ): { revision: number; registeredAt: string; updatedAt: string } => ({
    revision: existing ? existing.revision + 1 : 1,
    registeredAt: existing?.registeredAt ?? now,
    updatedAt: now
  });

  const registry: SkillRegistry = {
    upsertSkill(input: UpsertSkillInput, options?: AssetMutationOptions): SkillEntryRecord {
      const files = collectFilesInput(input.files);
      const skillMdContent = files.get('SKILL.md')!.toString('utf8');
      const meta = parseSkillFrontmatter(skillMdContent);
      const slug = normalizeSkillSlug(input.slug ?? meta.name);
      const index = loadIndex();
      const existingManaged = readManagedSkill(slug, index.meta);
      const existingExternal = index.entries[slug]
        ? buildExternalRecord(index.entries[slug]!, index.meta[slug])
        : null;
      const existing = existingManaged ?? existingExternal;
      const existingRevision = existing ? (existing.revision ?? 1) : undefined;
      const currentRevision = checkRevision('skill', slug, existingRevision, options);
      const now = new Date().toISOString();
      const next = nextSkillMeta(index.meta[slug], now);
      const archived = input.archived ?? existing?.archived ?? false;
      const metadata =
        input.metadata !== undefined ? cloneMetadata(input.metadata) : existing?.metadata;

      fs.mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
      const tempDir = path.join(
        skillsRoot,
        `.tmp-${slug}-${process.pid}-${randomBytes(6).toString('hex')}`
      );
      fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      try {
        for (const [relPath, content] of files.entries()) {
          const dest = path.join(tempDir, ...relPath.split('/'));
          const resolvedTemp = path.resolve(tempDir);
          const resolvedDest = path.resolve(dest);
          if (!resolvedDest.startsWith(`${resolvedTemp}${path.sep}`)) {
            throw new AgentValidationError(`Skill file escapes skill directory: ${relPath}`);
          }
          fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
          fs.writeFileSync(dest, content, { mode: 0o644 });
        }
        const targetDir = path.join(skillsRoot, slug);
        let existingDir: fs.Stats | null = null;
        try {
          existingDir = fs.lstatSync(targetDir);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        if (existingDir) {
          if (existingDir.isSymbolicLink()) {
            fs.unlinkSync(targetDir);
          } else if (existingDir.isDirectory()) {
            fs.rmSync(targetDir, { recursive: true, force: true });
          } else {
            fs.unlinkSync(targetDir);
          }
        }
        fs.renameSync(tempDir, targetDir);
        const nextMeta: SkillMetaEntry = {
          revision: existing ? currentRevision + 1 : 1,
          registeredAt: next.registeredAt,
          updatedAt: next.updatedAt,
          archived,
          ...(metadata !== undefined ? { metadata } : {})
        };
        index.meta[slug] = nextMeta;
        saveIndex(index);
        return {
          slug,
          name: meta.name,
          description: meta.description,
          sourceDir: targetDir,
          source: 'managed',
          archived: nextMeta.archived === true,
          revision: nextMeta.revision,
          registeredAt: nextMeta.registeredAt,
          updatedAt: nextMeta.updatedAt,
          ...(nextMeta.metadata !== undefined ? { metadata: { ...nextMeta.metadata } } : {})
        };
      } catch (err) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup failure.
        }
        throw err;
      }
    },

    registerSkillDirectory(
      sourceDir: string,
      slug?: string,
      options?: { readonly metadata?: Readonly<Record<string, unknown>> }
    ): SkillEntryRecord {
      if (!sourceDir || sourceDir.includes('\0')) {
        throw new AgentValidationError('Skill sourceDir must be a non-empty path');
      }
      const resolved = path.resolve(sourceDir);
      let dirStat: fs.Stats;
      try {
        dirStat = fs.lstatSync(resolved);
      } catch (err) {
        throw new AgentValidationError(`Skill sourceDir does not exist: ${resolved}`, {
          cause: err
        });
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new AgentValidationError(`Skill sourceDir must be a real directory: ${resolved}`);
      }
      const meta = readSkillMdFromDir(resolved);
      const normalizedSlug = normalizeSkillSlug(slug ?? meta.name);
      const index = loadIndex();
      if (readManagedSkill(normalizedSlug, index.meta)) {
        throw new AgentValidationError(
          `Skill slug "${normalizedSlug}" already exists in managed skills`
        );
      }
      const existingEntry = index.entries[normalizedSlug];
      const existingMeta = index.meta[normalizedSlug];
      const now = new Date().toISOString();
      const next = nextSkillMeta(existingMeta, now);
      const metadata =
        options?.metadata !== undefined
          ? cloneMetadata(options.metadata)
          : cloneMetadata(existingMeta?.metadata);
      const record: ExternalSkillIndexEntry = {
        slug: normalizedSlug,
        name: meta.name,
        description: meta.description,
        sourceDir: resolved,
        registeredAt: next.registeredAt
      };
      index.entries[normalizedSlug] = record;
      const nextMeta: SkillMetaEntry = {
        revision: existingEntry || existingMeta ? next.revision : 1,
        registeredAt: next.registeredAt,
        updatedAt: next.updatedAt,
        archived: existingMeta?.archived === true,
        ...(metadata !== undefined ? { metadata } : {})
      };
      index.meta[normalizedSlug] = nextMeta;
      saveIndex(index);
      return buildExternalRecord(record, nextMeta);
    },

    listSkills(options?: AssetListOptions): readonly SkillEntryRecord[] {
      const index = loadIndex();
      const records = new Map<string, SkillEntryRecord>();
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(skillsRoot, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const record = readManagedSkill(entry.name, index.meta);
        if (record) records.set(record.slug, record);
      }
      for (const [slug, entry] of Object.entries(index.entries)) {
        if (!records.has(slug)) {
          records.set(slug, buildExternalRecord(entry, index.meta[slug]));
        }
      }
      const all = [...records.values()].sort((a, b) => a.slug.localeCompare(b.slug));
      if (options?.includeArchived === false) {
        return all.filter((record) => record.archived !== true);
      }
      return all;
    },

    getSkill(slug: string): SkillEntryRecord | null {
      const normalized = normalizeSkillSlug(slug);
      const index = loadIndex();
      const managed = readManagedSkill(normalized, index.meta);
      if (managed) return managed;
      const external = index.entries[normalized];
      return external ? buildExternalRecord(external, index.meta[normalized]) : null;
    },

    removeSkill(slug: string): boolean {
      const normalized = normalizeSkillSlug(slug);
      let removed = false;
      const dir = path.join(skillsRoot, normalized);
      try {
        const stat = fs.lstatSync(dir);
        if (stat.isSymbolicLink()) {
          fs.unlinkSync(dir);
          removed = true;
        } else if (stat.isDirectory()) {
          fs.rmSync(dir, { recursive: true, force: true });
          removed = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      const index = loadIndex();
      let indexChanged = false;
      if (Object.hasOwn(index.entries, normalized)) {
        delete index.entries[normalized];
        indexChanged = true;
        removed = true;
      }
      if (Object.hasOwn(index.meta, normalized)) {
        delete index.meta[normalized];
        indexChanged = true;
        removed = true;
      }
      if (indexChanged) {
        saveIndex(index);
      }
      return removed;
    },

    setArchived(
      slug: string,
      archived: boolean,
      options?: AssetMutationOptions
    ): SkillEntryRecord {
      const normalized = normalizeSkillSlug(slug);
      const index = loadIndex();
      const existingManaged = readManagedSkill(normalized, index.meta);
      const existingExternal = index.entries[normalized]
        ? buildExternalRecord(index.entries[normalized]!, index.meta[normalized])
        : null;
      const existing = existingManaged ?? existingExternal;
      if (!existing) throw new AgentNotFoundError('skill', normalized);
      const currentRevision = checkRevision('skill', normalized, existing.revision ?? 1, options);
      const now = new Date().toISOString();
      const nextMeta: SkillMetaEntry = {
        revision: currentRevision + 1,
        registeredAt: existing.registeredAt ?? now,
        updatedAt: now,
        archived,
        ...(existing.metadata !== undefined ? { metadata: { ...existing.metadata } } : {})
      };
      index.meta[normalized] = nextMeta;
      saveIndex(index);
      return {
        ...existing,
        archived,
        revision: nextMeta.revision,
        registeredAt: nextMeta.registeredAt,
        updatedAt: nextMeta.updatedAt
      };
    },

    updateSkillMetadata(
      slug: string,
      patch: { readonly archived?: boolean; readonly metadata?: Readonly<Record<string, unknown>> },
      options?: AssetMutationOptions
    ): SkillEntryRecord {
      const normalized = normalizeSkillSlug(slug);
      const index = loadIndex();
      const existingManaged = readManagedSkill(normalized, index.meta);
      const existingExternal = index.entries[normalized]
        ? buildExternalRecord(index.entries[normalized]!, index.meta[normalized])
        : null;
      const existing = existingManaged ?? existingExternal;
      if (!existing) throw new AgentNotFoundError('skill', normalized);
      const currentRevision = checkRevision('skill', normalized, existing.revision ?? 1, options);
      const now = new Date().toISOString();
      const archived = patch.archived !== undefined ? patch.archived : existing.archived === true;
      const metadata =
        patch.metadata !== undefined ? cloneMetadata(patch.metadata) : cloneMetadata(existing.metadata);
      const nextMeta: SkillMetaEntry = {
        revision: currentRevision + 1,
        registeredAt: existing.registeredAt ?? now,
        updatedAt: now,
        archived,
        ...(metadata !== undefined ? { metadata } : {})
      };
      index.meta[normalized] = nextMeta;
      saveIndex(index);
      return {
        slug: existing.slug,
        name: existing.name,
        description: existing.description,
        sourceDir: existing.sourceDir,
        source: existing.source,
        registeredAt: nextMeta.registeredAt,
        archived,
        revision: nextMeta.revision,
        updatedAt: nextMeta.updatedAt,
        ...(metadata !== undefined ? { metadata: { ...metadata } } : {})
      };
    },

    readSkillFiles(slug: string): Readonly<Record<string, Uint8Array>> {
      const normalized = normalizeSkillSlug(slug);
      const record = registry.getSkill(normalized);
      if (!record) throw new AgentNotFoundError('skill', normalized);
      let rootStat: fs.Stats;
      try {
        rootStat = fs.lstatSync(record.sourceDir);
      } catch (err) {
        throw new AgentValidationError(`Skill directory cannot be inspected: ${record.sourceDir}`, {
          cause: err
        });
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new AgentValidationError(
          `Skill directory must be a real non-symlink directory: ${record.sourceDir}`
        );
      }
      const files = new Map<string, Buffer>();
      collectDirectoryFiles(record.sourceDir, record.sourceDir, files);
      const out: Record<string, Uint8Array> = {};
      for (const key of [...files.keys()].sort()) {
        out[key] = new Uint8Array(files.get(key)!);
      }
      return out;
    },

    computePackageHash(slug: string): string {
      const files = registry.readSkillFiles(slug);
      const root = createHash('sha256');
      for (const relPath of Object.keys(files).sort()) {
        const fileHex = createHash('sha256').update(files[relPath]!).digest('hex');
        root.update(`${relPath}\0${fileHex}\n`);
      }
      return `sha256:${root.digest('hex')}`;
    },

    resolveMountEntries(
      slugs: readonly string[]
    ): readonly { readonly slug: string; readonly sourceDir: string }[] {
      return slugs.map((slug) => {
        const record = registry.getSkill(slug);
        if (!record) throw new AgentNotFoundError('skill', slug);
        return { slug: record.slug, sourceDir: record.sourceDir };
      });
    },

    discoverHostSkills(options?: DiscoverHostSkillsOptions): readonly DiscoveredHostSkill[] {
      return discoverHostSkills(options);
    },

    importHostSkill(sourceDir: string, options?: { readonly slug?: string }): SkillEntryRecord {
      if (!sourceDir || sourceDir.includes('\0')) {
        throw new AgentValidationError('Skill sourceDir must be a non-empty path');
      }
      const resolved = path.resolve(sourceDir);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(resolved);
      } catch (err) {
        throw new AgentValidationError(`Host skill directory does not exist: ${resolved}`, {
          cause: err
        });
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new AgentValidationError(`Host skill must be a real directory: ${resolved}`);
      }
      const meta = readSkillMdFromDir(resolved);
      const files = new Map<string, Buffer>();
      collectDirectoryFiles(resolved, resolved, files);
      const inputFiles: Record<string, Buffer> = {};
      for (const [filePath, content] of files) {
        inputFiles[filePath] = content;
      }
      return registry.upsertSkill({
        slug: options?.slug ?? meta.name,
        files: inputFiles
      });
    }
  };

  return registry;
}

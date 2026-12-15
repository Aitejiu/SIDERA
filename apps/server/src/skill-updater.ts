import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type Dirent
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  CatalogModuleError,
  type CatalogModule,
  type ResourceManageContext,
  type ResourceSummary,
  type RoleSummary
} from '@sidera/catalog';
import {
  SKILL_LIMITS,
  extractSkillFrontmatterMetadata,
  rewriteSkillFrontmatterName,
  validateSkillPackage,
  type ResourceSourceFile,
  type SkillPackageInput
} from '@sidera/runtime';

import {
  runHostCommand,
  sanitizeOutputText,
  sanitizeSubprocessEnv,
  type CommandRunner
} from './runtime-updater.js';

export const SKILL_NAME_PATTERN =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/;

export const SKIPPED_SKILL_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  '.DS_Store'
]);

const MISSING_FRONTMATTER_NAME = '__sidera_missing_skill_frontmatter_name__';
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CHECK_TIMEOUT_MS = 8_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 60_000;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_TAR_BYTES = 10 * 1024 * 1024;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_LOCK_BYTES = 2 * 1024 * 1024;
const MAX_RETAINED_JOBS = 100;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/i;
const DIGEST_HEX_PATTERN = /^[0-9a-f]{64}$/i;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const CLI_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

const GIT_SAFE_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'protocol.file.allow=never',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'core.sshCommand=false'
] as const;

export interface CollectedSkillFile extends ResourceSourceFile {
  readonly bytes: number;
}

export interface BuiltSkillPackage {
  readonly name: string;
  readonly skillSlug: string;
  readonly description: string;
  readonly packageInput: SkillPackageInput;
  readonly packageHash: string;
  readonly fileCount: number;
  readonly totalBytes: number;
}

export class BadSkillError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'BadSkillError';
    this.reason = reason;
  }
}

export class SkillUpdaterError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly job?: SkillUpdateJobSnapshot;
  constructor(statusCode: number, code: string, message: string, job?: SkillUpdateJobSnapshot) {
    super(message);
    this.name = 'SkillUpdaterError';
    this.statusCode = statusCode;
    this.code = code;
    this.job = job;
  }
}

export interface SkillHostDirectory {
  readonly source: string;
  readonly path: string;
}

export type SkillUpdateStrategy =
  | 'github'
  | 'well_known'
  | 'host_directory'
  | 'cli_coupled'
  | 'local_created';

export type SkillUpdateStatus = 'update_available' | 'up_to_date' | 'check_failed';

export interface SkillUpdateInfo {
  readonly resourceId: string;
  readonly name: string;
  readonly skillSlug: string;
  readonly installedVersion: string;
  readonly latestVersion: string | null;
  readonly status: SkillUpdateStatus;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly strategy: SkillUpdateStrategy;
  readonly strategyLabel: string;
  readonly sourceLabel: string | null;
  readonly displayCommand: string | null;
  readonly reason: string | null;
  readonly checkedAt: string;
}

export type SkillUpdateJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface SkillUpdateJobSnapshot {
  readonly jobId: string;
  readonly resourceId: string;
  readonly name: string;
  readonly status: SkillUpdateJobStatus;
  readonly strategy: SkillUpdateStrategy;
  readonly strategyLabel: string;
  readonly lockKey: string | null;
  readonly previousVersion: string;
  readonly targetVersion: string | null;
  readonly currentVersion: string | null;
  readonly previousRevision: number;
  readonly currentRevision: number | null;
  readonly updated: boolean;
  readonly updatedRoleIds: readonly string[];
  readonly displayCommand: string | null;
  readonly outputSummary: string;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
}

export interface SkillUpdatesListResult {
  readonly items: Readonly<Record<string, SkillUpdateInfo>>;
  readonly jobs: Readonly<Record<string, SkillUpdateJobSnapshot>>;
  readonly checkedAt: string;
  readonly cached: boolean;
}

export interface SkillBatchUpdateOptions {
  readonly resourceIds?: readonly string[];
}

export interface SkillBatchUpdateResult {
  readonly jobs: readonly SkillUpdateJobSnapshot[];
}

export interface SkillUpdater {
  listUpdates(options?: { readonly refresh?: boolean }): Promise<SkillUpdatesListResult>;
  updateSkill(resourceId: string): Promise<SkillUpdateJobSnapshot>;
  updateBatch(options?: SkillBatchUpdateOptions): Promise<SkillBatchUpdateResult>;
  getJobsSnapshot(): Readonly<Record<string, SkillUpdateJobSnapshot>>;
  close(): Promise<void>;
}

export type GitHeadProbe = (sourceUrl: string, signal: AbortSignal) => Promise<string>;

export interface CreateSkillUpdaterOptions {
  readonly catalog: CatalogModule;
  readonly hostSkillDirectories: readonly SkillHostDirectory[];
  readonly homeDir?: string;
  readonly now?: () => Date;
  readonly fetch?: typeof globalThis.fetch;
  readonly runCommand?: CommandRunner;
  readonly probeGitHead?: GitHeadProbe;
  readonly env?: NodeJS.ProcessEnv;
  readonly cacheTtlMs?: number;
  readonly checkTimeoutMs?: number;
  readonly updateTimeoutMs?: number;
}

export interface SkillLockEntry {
  readonly lockKey: string;
  readonly sourceType: string;
  readonly source?: string;
  readonly sourceUrl?: string;
  readonly sourceBaseUrl?: string;
  readonly skillPath?: string;
  readonly commit?: string;
  readonly skillFolderHash?: string;
  readonly wellKnownDigest?: string;
}

interface HostSkillMatch {
  readonly isSymlink: boolean;
  readonly insideAllowedRoots: boolean;
  readonly realDir: string;
  readonly built?: BuiltSkillPackage;
  readonly errorReason?: string;
}

interface WellKnownIndexEntry {
  readonly name: string;
  readonly url: string | null;
  readonly digest: string | null;
}

type ResolvedSource =
  | { readonly kind: 'local_created' }
  | { readonly kind: 'github'; readonly lock: SkillLockEntry; readonly slug: string }
  | { readonly kind: 'well_known'; readonly lock: SkillLockEntry; readonly slug: string }
  | { readonly kind: 'host'; readonly slug: string };

interface QueuedTask {
  readonly jobId: string;
  readonly resourceId: string;
  readonly name: string;
  readonly strategy: SkillUpdateStrategy;
  readonly strategyLabel: string;
  readonly lockKey: string;
  readonly previousVersion: string;
  readonly previousRevision: number;
  readonly resolve: (snapshot: SkillUpdateJobSnapshot) => void;
  readonly reject: (error: unknown) => void;
}

interface CachedEntry {
  readonly info: SkillUpdateInfo;
  readonly expiresAtMs: number;
}

export function normalizeSkillSlug(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

export function insideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function encodeSkillFile(relativePath: string, bytes: Buffer): CollectedSkillFile {
  const text = bytes.toString('utf8');
  const utf8 = Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\u0000');
  return utf8
    ? { path: relativePath, encoding: 'utf8', content: text, bytes: bytes.length }
    : {
        path: relativePath,
        encoding: 'base64',
        content: bytes.toString('base64'),
        bytes: bytes.length
      };
}

export function collectSkillFiles(realSkillDir: string): CollectedSkillFile[] {
  const files: CollectedSkillFile[] = [];
  let totalBytes = 0;
  const visit = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name, 'en')
    );
    for (const entry of entries) {
      if (SKIPPED_SKILL_NAMES.has(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (!insideRoot(realSkillDir, fullPath)) {
        throw new BadSkillError('symlink_inside_skill_not_allowed');
      }
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new BadSkillError('symlink_inside_skill_not_allowed');
      }
      if (stat.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (files.length + 1 > SKILL_LIMITS.maxFiles || stat.size > SKILL_LIMITS.maxFileBytes) {
        throw new BadSkillError('skill_package_too_large');
      }
      totalBytes += stat.size;
      if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
        throw new BadSkillError('skill_package_too_large');
      }
      const relativePath = path.relative(realSkillDir, fullPath).split(path.sep).join('/');
      files.push(encodeSkillFile(relativePath, readFileSync(fullPath)));
    }
  };
  visit(realSkillDir);
  return files;
}

export function buildSkillPackageFromFiles(
  files: readonly CollectedSkillFile[],
  options: { readonly directoryName: string; readonly fallbackSlug: string }
): BuiltSkillPackage {
  const rootFile = files.find((file) => file.path === 'SKILL.md');
  if (rootFile === undefined || rootFile.encoding !== 'utf8') {
    throw new BadSkillError('missing_skill_md');
  }
  const rawMetadata = extractSkillFrontmatterMetadata(
    rootFile.content,
    MISSING_FRONTMATTER_NAME
  );
  const rawName =
    rawMetadata.name === MISSING_FRONTMATTER_NAME ? undefined : rawMetadata.name;
  const displayName = rawName ?? options.directoryName;
  const skillSlug =
    normalizeSkillSlug(displayName) ||
    normalizeSkillSlug(options.directoryName) ||
    options.fallbackSlug;
  const description = rawMetadata.description.trim().slice(0, 4_000);
  const needsRewrite = rawName === undefined || !SKILL_NAME_PATTERN.test(rawName);
  const packageFiles = files.map((file) =>
    needsRewrite && file.path === 'SKILL.md'
      ? {
          path: file.path,
          encoding: file.encoding,
          content: rewriteSkillFrontmatterName(file.content, skillSlug)
        }
      : { path: file.path, encoding: file.encoding, content: file.content }
  );
  const packageInput: SkillPackageInput = {
    format: 'sidera-skill-v1',
    files: packageFiles
  };
  const validated = validateSkillPackage(packageInput);
  return {
    name: displayName,
    skillSlug,
    description,
    packageInput,
    packageHash: validated.manifest.packageHash,
    fileCount: validated.manifest.files.length,
    totalBytes: validated.manifest.totalBytes
  };
}

export function buildSkillPackageFromDirectory(
  realSkillDir: string,
  fallbackSlug?: string
): BuiltSkillPackage {
  const files = collectSkillFiles(realSkillDir);
  const directoryName = path.basename(realSkillDir);
  const key =
    fallbackSlug ??
    `skill-${createHash('sha256').update(realSkillDir).digest('hex').slice(0, 6)}`;
  return buildSkillPackageFromFiles(files, { directoryName, fallbackSlug: key });
}

export function resourceManageContext(resource: ResourceSummary): ResourceManageContext {
  return {
    actor: 'local-owner',
    action: 'manage',
    ...(resource.ownership?.kind === 'role' ? { roleId: resource.ownership.roleId } : {})
  };
}

function upgradedResourceRefs(
  refs: RoleSummary['resources'],
  latestRevisions: ReadonlyMap<string, number>
): Array<{ readonly resourceId: string; readonly revision: number }> | undefined {
  let changed = false;
  const next = refs.map((ref) => {
    const latest = latestRevisions.get(ref.resourceId);
    if (latest !== undefined && ref.revision < latest) {
      changed = true;
      return { resourceId: ref.resourceId, revision: latest };
    }
    return { resourceId: ref.resourceId, revision: ref.revision };
  });
  return changed ? next : undefined;
}

export async function advanceMountedRoles(
  catalog: CatalogModule,
  latestRevisions: ReadonlyMap<string, number>,
  options?: { readonly excludeRoleId?: string }
): Promise<readonly string[]> {
  if (latestRevisions.size === 0) return [];
  const roles = await catalog.service.listRoles({ includeArchived: false });
  const updatedRoleIds: string[] = [];
  for (const role of roles) {
    if (role.archived || role.roleId === options?.excludeRoleId) continue;
    const upgraded = upgradedResourceRefs(role.resources, latestRevisions);
    if (upgraded === undefined) continue;
    try {
      await catalog.service.updateRole(role.roleId, role.revision, { resources: upgraded });
      updatedRoleIds.push(role.roleId);
    } catch (error) {
      if (
        error instanceof CatalogModuleError &&
        (error.code === 'role_not_found' || error.reasonCode === 'role_archived')
      ) {
        continue;
      }
      if (!(error instanceof CatalogModuleError) || error.code !== 'revision_conflict') {
        throw error;
      }
      const latestRole = await catalog.service.getRole({ roleId: role.roleId });
      if (latestRole.archived) continue;
      const retried = upgradedResourceRefs(latestRole.resources, latestRevisions);
      if (retried === undefined) continue;
      await catalog.service.updateRole(latestRole.roleId, latestRole.revision, {
        resources: retried
      });
      updatedRoleIds.push(latestRole.roleId);
    }
  }
  return updatedRoleIds;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function readCommitSha(value: unknown): string | undefined {
  const trimmed = readOptionalString(value);
  return trimmed !== undefined && COMMIT_SHA_PATTERN.test(trimmed)
    ? trimmed.toLowerCase()
    : undefined;
}

function normalizeDigest(value: unknown): string | null {
  const trimmed = readOptionalString(value);
  if (trimmed === undefined) return null;
  if (trimmed.toLowerCase().startsWith('sha256:')) {
    const hex = trimmed.slice('sha256:'.length).toLowerCase();
    return DIGEST_HEX_PATTERN.test(hex) ? `sha256:${hex}` : null;
  }
  return DIGEST_HEX_PATTERN.test(trimmed) ? `sha256:${trimmed.toLowerCase()}` : null;
}

function shortDigest(digest: string | null): string | null {
  if (digest === null) return null;
  return digest.slice(0, 15);
}

function skillPackageHash(resource: ResourceSummary): string | undefined {
  return resource.package !== undefined && 'packageHash' in resource.package
    ? resource.package.packageHash
    : undefined;
}

function slugForResource(resource: ResourceSummary): string {
  const configured = readOptionalString(resource.configuration.skillSlug);
  if (configured !== undefined) return configured;
  return normalizeSkillSlug(resource.name) || resource.resourceId.slice(0, 8);
}

function validateHttpsUrl(raw: string, label: string): URL {
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed.startsWith('-') ||
    CONTROL_CHAR_PATTERN.test(trimmed) ||
    /\s/.test(trimmed)
  ) {
    throw new BadSkillError(`invalid_${label}_url`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BadSkillError(`invalid_${label}_url`);
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
    throw new BadSkillError(`invalid_${label}_url`);
  }
  return parsed;
}

function parseRepoSkillDir(rawSkillPath: string): {
  readonly skillDir: string;
  readonly segments: readonly string[];
} {
  const trimmed = rawSkillPath.trim();
  if (
    trimmed === '' ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('-') ||
    trimmed.includes('\\') ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new BadSkillError('invalid_skill_path');
  }
  const dirPart =
    trimmed === 'SKILL.md'
      ? ''
      : trimmed.endsWith('/SKILL.md')
        ? trimmed.slice(0, -'/SKILL.md'.length)
        : trimmed;
  if (dirPart === '') return { skillDir: '', segments: [] };
  const segments = dirPart.split('/');
  for (const segment of segments) {
    if (
      segment === '' ||
      segment === '.' ||
      segment === '..' ||
      SKIPPED_SKILL_NAMES.has(segment)
    ) {
      throw new BadSkillError('invalid_skill_path');
    }
  }
  return { skillDir: segments.join('/'), segments };
}

export function readSkillLockMap(homeDir: string): readonly SkillLockEntry[] {
  const lockPath = path.join(homeDir, '.agents', '.skill-lock.json');
  try {
    if (!existsSync(lockPath)) return [];
    const stat = lstatSync(lockPath);
    if (!stat.isFile() || stat.size > MAX_LOCK_BYTES) return [];
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.skills)) return [];
    const entries: SkillLockEntry[] = [];
    for (const [lockKey, raw] of Object.entries(parsed.skills)) {
      if (lockKey === '__proto__' || lockKey === 'constructor' || lockKey === 'prototype') continue;
      if (!isRecord(raw)) continue;
      const sourceType = readOptionalString(raw.sourceType);
      if (sourceType === undefined) continue;
      entries.push({
        lockKey,
        sourceType,
        ...(readOptionalString(raw.source) === undefined
          ? {}
          : { source: readOptionalString(raw.source) }),
        ...(readOptionalString(raw.sourceUrl) === undefined
          ? {}
          : { sourceUrl: readOptionalString(raw.sourceUrl) }),
        ...(readOptionalString(raw.sourceBaseUrl) === undefined
          ? {}
          : { sourceBaseUrl: readOptionalString(raw.sourceBaseUrl) }),
        ...(readOptionalString(raw.skillPath) === undefined
          ? {}
          : { skillPath: readOptionalString(raw.skillPath) }),
        ...(readOptionalString(raw.commit) === undefined
          ? {}
          : { commit: readOptionalString(raw.commit) }),
        ...(readOptionalString(raw.skillFolderHash) === undefined
          ? {}
          : { skillFolderHash: readOptionalString(raw.skillFolderHash) }),
        ...(readOptionalString(raw.wellKnownDigest) === undefined
          ? {}
          : { wellKnownDigest: readOptionalString(raw.wellKnownDigest) })
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function findLockEntry(
  entries: readonly SkillLockEntry[],
  skillSlug: string,
  resourceName: string
): SkillLockEntry | undefined {
  return (
    entries.find((entry) => entry.lockKey === skillSlug) ??
    entries.find((entry) => entry.lockKey === resourceName) ??
    entries.find((entry) => normalizeSkillSlug(entry.lockKey) === skillSlug)
  );
}

export function lockUpstreamRef(lock: SkillLockEntry | undefined): string | undefined {
  if (lock?.sourceType === 'github') return readCommitSha(lock.commit);
  if (lock?.sourceType === 'well-known') return normalizeDigest(lock.wellKnownDigest) ?? undefined;
  return undefined;
}

/**
 * Returns true when an imported skill in Catalog has been updated directly from
 * upstream (GitHub or Well-Known) while the host skill directory still matches
 * the untouched pre-update host copy and an older/mismatched `.skill-lock.json`
 * entry. Shared by `skill-updater` and `skills-import` so `ScanSkills` never
 * flags or silently downgrades upstream-ahead skills back to stale host files.
 */
export function isHostStaleBehindUpstream(
  resource: ResourceSummary,
  lock: SkillLockEntry | undefined,
  hostPackageHash: string
): boolean {
  if (lock === undefined) return false;
  if (skillPackageHash(resource) === hostPackageHash) return false;
  const importedHostHash = readOptionalString(resource.configuration.importedHostPackageHash);
  if (importedHostHash !== undefined && hostPackageHash !== importedHostHash) {
    return false;
  }
  if (lock.sourceType === 'github') {
    const configCommit = readCommitSha(resource.configuration.upstreamCommit);
    const lockCommit = readCommitSha(lock.commit);
    return configCommit !== undefined && (lockCommit === undefined || configCommit !== lockCommit);
  }
  if (lock.sourceType === 'well-known') {
    const configDigest = normalizeDigest(resource.configuration.wellKnownDigest);
    const lockDigest = normalizeDigest(lock.wellKnownDigest);
    return configDigest !== null && (lockDigest === null || configDigest !== lockDigest);
  }
  return false;
}

export function buildSyncedHostConfiguration(
  current: Readonly<Record<string, unknown>>,
  options: {
    readonly packageHash: string;
    readonly lock: SkillLockEntry | undefined;
    readonly syncFromLock: boolean;
  }
): Readonly<Record<string, unknown>> {
  const next: Record<string, unknown> = {
    ...current,
    packageHash: options.packageHash,
    importedHostPackageHash: options.packageHash
  };
  const previousLockRef = readOptionalString(current.importedHostLockRef);
  const currentLock = options.syncFromLock ? options.lock : undefined;
  if (currentLock?.sourceType === 'github') {
    delete next.wellKnownDigest;
    const lockCommit = readCommitSha(currentLock.commit);
    if (lockCommit !== undefined && (previousLockRef === undefined || lockCommit !== previousLockRef)) {
      next.upstreamCommit = lockCommit;
      next.importedHostLockRef = lockCommit;
    } else {
      delete next.upstreamCommit;
      delete next.importedHostLockRef;
    }
  } else if (currentLock?.sourceType === 'well-known') {
    delete next.upstreamCommit;
    const lockDigest = normalizeDigest(currentLock.wellKnownDigest);
    if (lockDigest !== null && (previousLockRef === undefined || lockDigest !== previousLockRef)) {
      next.wellKnownDigest = lockDigest;
      next.importedHostLockRef = lockDigest;
    } else {
      delete next.wellKnownDigest;
      delete next.importedHostLockRef;
    }
  } else {
    delete next.upstreamCommit;
    delete next.wellKnownDigest;
    delete next.importedHostLockRef;
  }
  return next;
}

function detectCliCoupled(
  isSymlink: boolean,
  insideAllowedRoots: boolean,
  realDir: string
): { readonly strategy: 'cli_coupled'; readonly strategyLabel: string; readonly displayCommand: string | null } | null {
  if (!isSymlink || insideAllowedRoots) return null;
  const slash = realDir.replaceAll('\\', '/').toLowerCase();
  if (/\/ego(?:\/|-skills|$)/.test(slash)) {
    return {
      strategy: 'cli_coupled',
      strategyLabel: '随本机 CLI 更新',
      displayCommand: 'ego-browser upgrade'
    };
  }
  const shareMatch =
    /\/(?:\.local\/share|library\/application support|opt\/homebrew|usr\/local\/share)\/([^/]+)(?:\/|$)/.exec(
      slash
    );
  const cliName = shareMatch?.[1];
  if (cliName !== undefined && CLI_NAME_PATTERN.test(cliName)) {
    return {
      strategy: 'cli_coupled',
      strategyLabel: '随本机 CLI 更新',
      displayCommand: `${cliName} upgrade`
    };
  }
  return null;
}

function createHostSkillIndex(
  directories: readonly SkillHostDirectory[]
): {
  find(skillSlug: string, resourceName: string): HostSkillMatch | undefined;
} {
  const allowedRealRoots: string[] = [];
  for (const directory of directories) {
    if (!existsSync(directory.path)) continue;
    try {
      const realRoot = realpathSync(directory.path);
      if (statSync(realRoot).isDirectory() && !allowedRealRoots.includes(realRoot)) {
        allowedRealRoots.push(realRoot);
      }
    } catch {
      continue;
    }
  }

  interface Candidate {
    readonly entryName: string;
    readonly isSymlink: boolean;
    readonly insideAllowedRoots: boolean;
    readonly realDir: string;
  }

  const candidates: Candidate[] = [];
  const seenReal = new Set<string>();
  for (const directory of directories) {
    if (!existsSync(directory.path)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(directory.path, entry.name);
      try {
        const stat = lstatSync(full);
        const isSymlink = stat.isSymbolicLink();
        if (!isSymlink && !stat.isDirectory()) continue;
        const realDir = realpathSync(full);
        if (realDir === path.parse(realDir).root) continue;
        if (!statSync(realDir).isDirectory()) continue;
        if (seenReal.has(realDir)) continue;
        seenReal.add(realDir);
        const insideAllowedRoots = allowedRealRoots.some((root) => insideRoot(root, realDir));
        candidates.push({ entryName: entry.name, isSymlink, insideAllowedRoots, realDir });
      } catch {
        continue;
      }
    }
  }

  const builtCache = new Map<string, HostSkillMatch>();
  const inspectCandidate = (candidate: Candidate): HostSkillMatch => {
    const cached = builtCache.get(candidate.realDir);
    if (cached !== undefined) return cached;
    if (!existsSync(path.join(candidate.realDir, 'SKILL.md'))) {
      const result: HostSkillMatch = {
        isSymlink: candidate.isSymlink,
        insideAllowedRoots: candidate.insideAllowedRoots,
        realDir: candidate.realDir,
        errorReason: 'missing_skill_md'
      };
      builtCache.set(candidate.realDir, result);
      return result;
    }
    try {
      const built = buildSkillPackageFromDirectory(candidate.realDir);
      const result: HostSkillMatch = {
        isSymlink: candidate.isSymlink,
        insideAllowedRoots: candidate.insideAllowedRoots,
        realDir: candidate.realDir,
        built
      };
      builtCache.set(candidate.realDir, result);
      return result;
    } catch (error) {
      const result: HostSkillMatch = {
        isSymlink: candidate.isSymlink,
        insideAllowedRoots: candidate.insideAllowedRoots,
        realDir: candidate.realDir,
        errorReason: error instanceof BadSkillError ? error.reason : 'skill_package_invalid'
      };
      builtCache.set(candidate.realDir, result);
      return result;
    }
  };

  return {
    find(skillSlug: string, resourceName: string): HostSkillMatch | undefined {
      const byName =
        candidates.find((c) => c.entryName === skillSlug) ??
        candidates.find((c) => c.entryName === resourceName) ??
        candidates.find((c) => normalizeSkillSlug(c.entryName) === skillSlug);
      if (byName !== undefined) return inspectCandidate(byName);
      for (const candidate of candidates) {
        if (!candidate.insideAllowedRoots) continue;
        const inspected = inspectCandidate(candidate);
        if (
          inspected.built !== undefined &&
          (inspected.built.skillSlug === skillSlug || inspected.built.name === resourceName)
        ) {
          return inspected;
        }
      }
      return undefined;
    }
  };
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buffer[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buffer: Buffer, start: number, length: number): string {
  const slice = buffer.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

function readTarOctal(buffer: Buffer, start: number, length: number): number {
  const raw = readTarString(buffer, start, length).trim();
  if (raw === '') return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new BadSkillError('skill_archive_invalid_header');
  }
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(buffer: Buffer, offset: number): boolean {
  const expected = readTarOctal(buffer, offset + 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : buffer[offset + i]!;
  }
  return sum === expected;
}

function parsePaxHeader(payload: Buffer): { readonly path?: string; readonly size?: number } {
  let byteOffset = 0;
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  while (byteOffset < payload.length) {
    const space = payload.indexOf(0x20, byteOffset);
    if (space < 0) break;
    const len = Number.parseInt(payload.subarray(byteOffset, space).toString('ascii'), 10);
    if (!Number.isInteger(len) || len <= 0 || byteOffset + len > payload.length) break;
    const record = payload.subarray(byteOffset, byteOffset + len).toString('utf8');
    const sp = record.indexOf(' ');
    const eq = record.indexOf('=', sp + 1);
    if (sp >= 0 && eq > sp) {
      const key = record.slice(sp + 1, eq);
      const val = record.slice(eq + 1).replace(/\n$/, '');
      if (key === 'path') paxPath = val;
      if (key === 'size' && /^\d+$/.test(val)) paxSize = Number.parseInt(val, 10);
    }
    byteOffset += len;
  }
  return {
    ...(paxPath === undefined ? {} : { path: paxPath }),
    ...(paxSize === undefined ? {} : { size: paxSize })
  };
}

function normalizeArchiveEntryPath(rawPath: string): string {
  if (
    rawPath.startsWith('/') ||
    rawPath.includes('\\') ||
    CONTROL_CHAR_PATTERN.test(rawPath)
  ) {
    throw new BadSkillError('skill_archive_path_traversal');
  }
  const rawSegments = rawPath.split('/');
  const kept: string[] = [];
  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      throw new BadSkillError('skill_archive_path_traversal');
    }
    kept.push(segment);
  }
  return kept.join('/');
}

function extractTarGzSkillFiles(archiveBuffer: Buffer): CollectedSkillFile[] {
  let tar: Buffer;
  try {
    tar = gunzipSync(archiveBuffer, { maxOutputLength: MAX_TAR_BYTES });
  } catch {
    throw new BadSkillError('skill_archive_invalid_or_too_large');
  }
  const files: CollectedSkillFile[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let offset = 0;
  let zeroBlocks = 0;
  let pendingLongName: string | undefined;
  let pendingPax: { readonly path?: string; readonly size?: number } | undefined;

  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      zeroBlocks += 1;
      offset += 512;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;
    if (!verifyTarChecksum(tar, offset)) {
      throw new BadSkillError('skill_archive_invalid_header');
    }
    const name = readTarString(tar, offset, 100);
    const headerSize = readTarOctal(tar, offset + 124, 12);
    const typeflag = String.fromCharCode(tar[offset + 156]!);
    const magic = tar.subarray(offset + 257, offset + 262).toString('ascii');
    const prefix = magic === 'ustar' ? readTarString(tar, offset + 345, 155) : '';
    const ustarPath = prefix ? `${prefix}/${name}` : name;

    const dataStart = offset + 512;
    const isMeta = typeflag === 'L' || typeflag === 'x' || typeflag === 'g';
    const size = isMeta ? headerSize : (pendingPax?.size ?? headerSize);
    if (size < 0 || dataStart + size > tar.length) {
      throw new BadSkillError('skill_archive_truncated');
    }
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = Math.min(tar.length, dataStart + paddedSize);

    if (typeflag === 'L') {
      if (size > 4096) throw new BadSkillError('skill_archive_invalid_header');
      pendingLongName = tar
        .subarray(dataStart, dataStart + size)
        .toString('utf8')
        .replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 'x') {
      if (size > 64 * 1024) throw new BadSkillError('skill_archive_invalid_header');
      pendingPax = parsePaxHeader(tar.subarray(dataStart, dataStart + size));
      continue;
    }
    if (typeflag === 'g') {
      pendingPax = undefined;
      pendingLongName = undefined;
      continue;
    }

    const effectiveRawPath = pendingPax?.path ?? pendingLongName ?? ustarPath;
    pendingPax = undefined;
    pendingLongName = undefined;

    if (typeflag === '1' || typeflag === '2') {
      throw new BadSkillError('symlink_inside_skill_not_allowed');
    }
    if (typeflag !== '\0' && typeflag !== '0' && typeflag !== '5') {
      throw new BadSkillError('skill_archive_invalid_entry');
    }

    const normalizedPath = normalizeArchiveEntryPath(effectiveRawPath);
    if (typeflag === '5' || normalizedPath === '') continue;
    const segments = normalizedPath.split('/');
    if (segments.some((segment) => SKIPPED_SKILL_NAMES.has(segment))) continue;
    if (seenPaths.has(normalizedPath)) {
      throw new BadSkillError('skill_archive_duplicate_path');
    }
    if (files.length + 1 > SKILL_LIMITS.maxFiles || size > SKILL_LIMITS.maxFileBytes) {
      throw new BadSkillError('skill_package_too_large');
    }
    totalBytes += size;
    if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
      throw new BadSkillError('skill_package_too_large');
    }
    seenPaths.add(normalizedPath);
    files.push(encodeSkillFile(normalizedPath, Buffer.from(tar.subarray(dataStart, dataStart + size))));
  }

  // Unwrap a single enclosing root directory (e.g. `<slug>/SKILL.md`) when SKILL.md is not at root.
  if (!files.some((file) => file.path === 'SKILL.md') && files.length > 0) {
    const firstSegments = files.map((file) => file.path.split('/'));
    const wrapper = firstSegments[0]?.[0];
    if (
      wrapper !== undefined &&
      firstSegments.every((parts) => parts.length >= 2 && parts[0] === wrapper) &&
      files.some((file) => file.path === `${wrapper}/SKILL.md`)
    ) {
      const stripPrefix = `${wrapper}/`;
      return files
        .map((file) => ({ ...file, path: file.path.slice(stripPrefix.length) }))
        .sort((left, right) => left.path.localeCompare(right.path, 'en'));
    }
  }

  return files.sort((left, right) => left.path.localeCompare(right.path, 'en'));
}

function parseWellKnownIndex(payload: unknown): readonly WellKnownIndexEntry[] {
  const out: WellKnownIndexEntry[] = [];
  const pushItem = (fallbackName: string | undefined, item: unknown): void => {
    if (!isRecord(item)) return;
    const rawName =
      readOptionalString(item.name) ??
      readOptionalString(item.slug) ??
      readOptionalString(item.id) ??
      fallbackName;
    const url = readOptionalString(item.url) ?? null;
    const digest = normalizeDigest(item.digest ?? item.sha256);
    if (rawName !== undefined) {
      out.push({ name: rawName, url, digest });
    } else if (url !== null) {
      out.push({ name: path.posix.basename(url).replace(/\.tar\.gz$/i, ''), url, digest });
    }
  };

  if (Array.isArray(payload)) {
    for (const item of payload) pushItem(undefined, item);
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.skills)) {
      for (const item of payload.skills) pushItem(undefined, item);
    } else if (isRecord(payload.skills)) {
      for (const [key, item] of Object.entries(payload.skills)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        pushItem(key, item);
      }
    }
  }
  return out;
}

function sanitizeGitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith('GIT_')) continue;
    cleaned[key] = value;
  }
  return sanitizeSubprocessEnv(cleaned, {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_ASKPASS: '/usr/bin/false',
    LC_ALL: 'C',
    LANG: 'C'
  });
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (error instanceof SkillUpdaterError) return error.statusCode === 504;
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function createSkillUpdater(options: CreateSkillUpdaterOptions): SkillUpdater {
  const { catalog, hostSkillDirectories } = options;
  const resolveHomeDir = () => options.homeDir ?? os.homedir();
  const now = options.now ?? (() => new Date());
  const fetchFn = options.fetch ?? globalThis.fetch;
  const runCmd = options.runCommand ?? runHostCommand;
  const baseEnv = options.env ?? process.env;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const updateTimeoutMs = options.updateTimeoutMs ?? DEFAULT_UPDATE_TIMEOUT_MS;

  const cache = new Map<string, CachedEntry>();
  const jobsByResourceId = new Map<string, SkillUpdateJobSnapshot>();
  const activeJobsByResourceId = new Map<
    string,
    { readonly jobId: string; readonly promise: Promise<SkillUpdateJobSnapshot> }
  >();
  const lockQueues = new Map<string, QueuedTask[]>();
  const runningLocks = new Set<string>();
  const activeAbortControllers = new Set<AbortController>();
  const activeOperations = new Set<Promise<unknown>>();
  let closed = false;

  function redactMessage(raw: string, maxChars = 500): string {
    const homeDir = resolveHomeDir();
    const tmpDir = os.tmpdir();
    let text = raw;
    if (homeDir) text = text.split(homeDir).join('~');
    if (tmpDir) text = text.split(tmpDir).join('<tmp>');
    return sanitizeOutputText(text, baseEnv, maxChars);
  }

  function assertOpen(): void {
    if (closed) {
      throw new SkillUpdaterError(503, 'skill_updater_closed', 'Skill updater is closing.');
    }
  }

  function trackOperation<T>(promise: Promise<T>): Promise<T> {
    activeOperations.add(promise);
    return promise.finally(() => {
      activeOperations.delete(promise);
    });
  }

  function recordJob(snapshot: SkillUpdateJobSnapshot): SkillUpdateJobSnapshot {
    jobsByResourceId.set(snapshot.resourceId, snapshot);
    if (jobsByResourceId.size > MAX_RETAINED_JOBS) {
      const terminal = [...jobsByResourceId.entries()]
        .filter(([, entry]) => entry.status === 'succeeded' || entry.status === 'failed')
        .sort((left, right) =>
          (left[1].finishedAt ?? left[1].queuedAt).localeCompare(
            right[1].finishedAt ?? right[1].queuedAt
          )
        );
      for (const [key] of terminal) {
        if (jobsByResourceId.size <= MAX_RETAINED_JOBS) break;
        jobsByResourceId.delete(key);
      }
    }
    return snapshot;
  }

  function getJobsSnapshot(): Readonly<Record<string, SkillUpdateJobSnapshot>> {
    const out: Record<string, SkillUpdateJobSnapshot> = {};
    for (const [resourceId, job] of jobsByResourceId.entries()) {
      out[resourceId] = job;
    }
    return out;
  }

  function createScopedController(timeoutMs: number): {
    readonly controller: AbortController;
    readonly cleanup: () => void;
    readonly didTimeout: () => boolean;
  } {
    const controller = new AbortController();
    let timedOut = false;
    activeAbortControllers.add(controller);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    return {
      controller,
      didTimeout: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        activeAbortControllers.delete(controller);
      }
    };
  }

  async function downloadBoundedBytes(
    url: URL,
    timeoutMs: number,
    maxBytes: number,
    accept: string
  ): Promise<Buffer> {
    assertOpen();
    const { controller, cleanup, didTimeout } = createScopedController(timeoutMs);
    try {
      const response = await fetchFn(url.toString(), {
        method: 'GET',
        headers: { accept },
        signal: controller.signal
      });
      if (response.url !== '') {
        validateHttpsUrl(response.url, 'redirect');
      }
      if (!response.ok) {
        throw new SkillUpdaterError(502, 'skill_update_failed', `远端返回 HTTP ${response.status}`);
      }
      const contentLength = response.headers.get('content-length');
      if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
        if (Number.parseInt(contentLength.trim(), 10) > maxBytes) {
          throw new SkillUpdaterError(
            502,
            'skill_archive_too_large',
            `下载体积超过上限（${maxBytes} 字节）。`
          );
        }
      }
      if (response.body === null) {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) {
          throw new SkillUpdaterError(
            502,
            'skill_archive_too_large',
            `下载体积超过上限（${maxBytes} 字节）。`
          );
        }
        return buffer;
      }
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new SkillUpdaterError(
              502,
              'skill_archive_too_large',
              `下载体积超过上限（${maxBytes} 字节）。`
            );
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    } catch (error) {
      if (error instanceof SkillUpdaterError) throw error;
      if (didTimeout() || isAbortOrTimeoutError(error)) {
        throw new SkillUpdaterError(504, 'skill_update_timeout', '远端请求超时。');
      }
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        redactMessage(error instanceof Error ? error.message : String(error), 300)
      );
    } finally {
      cleanup();
    }
  }

  async function defaultProbeGitHead(sourceUrl: string, signal: AbortSignal): Promise<string> {
    const result = await runCmd({
      command: 'git',
      args: [...GIT_SAFE_ARGS, 'ls-remote', '--', sourceUrl, 'HEAD'],
      env: sanitizeGitEnv(baseEnv),
      timeoutMs: checkTimeoutMs,
      signal
    });
    if (result.timedOut) {
      throw new SkillUpdaterError(504, 'skill_update_timeout', 'git ls-remote 超时。');
    }
    if (result.exitCode !== 0) {
      const detail = redactMessage(result.stderr || result.stdout || `exit ${result.exitCode}`, 240);
      throw new SkillUpdaterError(502, 'skill_update_failed', detail);
    }
    const match = /^([0-9a-f]{40,64})\s+HEAD$/mi.exec(result.stdout);
    if (!match?.[1]) {
      throw new SkillUpdaterError(502, 'skill_update_failed', '未能从 git ls-remote 解析 HEAD 提交。');
    }
    return match[1].toLowerCase();
  }

  async function probeGitHead(sourceUrl: string): Promise<string> {
    assertOpen();
    const validated = validateHttpsUrl(sourceUrl, 'github');
    const { controller, cleanup, didTimeout } = createScopedController(checkTimeoutMs);
    try {
      const probe = options.probeGitHead ?? defaultProbeGitHead;
      const sha = await probe(validated.toString(), controller.signal);
      const normalized = readCommitSha(sha);
      if (normalized === undefined) {
        throw new SkillUpdaterError(502, 'skill_update_failed', '远端返回的 HEAD SHA 无效。');
      }
      return normalized;
    } catch (error) {
      if (error instanceof SkillUpdaterError) throw error;
      if (didTimeout() || isAbortOrTimeoutError(error)) {
        throw new SkillUpdaterError(504, 'skill_update_timeout', 'git ls-remote 超时。');
      }
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        redactMessage(error instanceof Error ? error.message : String(error), 240)
      );
    } finally {
      cleanup();
    }
  }

  async function fetchWellKnownIndex(sourceBaseUrl: string): Promise<{
    readonly indexUrl: URL;
    readonly baseUrl: URL;
    readonly entries: readonly WellKnownIndexEntry[];
  }> {
    const baseUrl = validateHttpsUrl(sourceBaseUrl, 'well_known_base');
    const normalizedBase = baseUrl.toString().replace(/\/+$/, '');
    const indexUrl = validateHttpsUrl(
      `${normalizedBase}/.well-known/agent-skills/index.json`,
      'well_known_index'
    );
    const bytes = await downloadBoundedBytes(
      indexUrl,
      checkTimeoutMs,
      MAX_INDEX_BYTES,
      'application/json'
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch {
      throw new SkillUpdaterError(502, 'skill_update_failed', 'Well-Known index.json 不是合法 JSON。');
    }
    return { indexUrl, baseUrl, entries: parseWellKnownIndex(parsed) };
  }

  function matchWellKnownEntry(
    entries: readonly WellKnownIndexEntry[],
    lock: SkillLockEntry,
    slug: string,
    resourceName: string
  ): WellKnownIndexEntry | undefined {
    return (
      entries.find((entry) => entry.name === lock.lockKey) ??
      entries.find((entry) => entry.name === slug) ??
      entries.find((entry) => entry.name === resourceName) ??
      entries.find((entry) => normalizeSkillSlug(entry.name) === slug) ??
      entries.find((entry) => entry.url !== null && entry.url.endsWith(`/${slug}.tar.gz`))
    );
  }

  function resolveSource(
    resource: ResourceSummary,
    lockEntries: readonly SkillLockEntry[]
  ): ResolvedSource {
    if (resource.configuration.importedFromHost !== true) {
      return { kind: 'local_created' };
    }
    const slug = slugForResource(resource);
    const lock = findLockEntry(lockEntries, slug, resource.name);
    if (
      lock !== undefined &&
      lock.sourceType === 'github' &&
      lock.sourceUrl !== undefined &&
      lock.skillPath !== undefined
    ) {
      return { kind: 'github', lock, slug };
    }
    if (
      lock !== undefined &&
      lock.sourceType === 'well-known' &&
      lock.sourceBaseUrl !== undefined
    ) {
      return { kind: 'well_known', lock, slug };
    }
    return { kind: 'host', slug };
  }

  function strategyMetaFor(
    source: ResolvedSource,
    hostMatch: HostSkillMatch | undefined,
    resource: ResourceSummary
  ): {
    readonly strategy: SkillUpdateStrategy;
    readonly strategyLabel: string;
    readonly lockKey: string | null;
    readonly canUpdate: boolean;
    readonly displayCommand: string | null;
  } {
    if (source.kind === 'local_created') {
      return {
        strategy: 'local_created',
        strategyLabel: '本地自建',
        lockKey: null,
        canUpdate: false,
        displayCommand: null
      };
    }
    if (source.kind === 'github') {
      return {
        strategy: 'github',
        strategyLabel: 'GitHub 技能源',
        lockKey: `github:${(source.lock.sourceUrl ?? '').trim().toLowerCase()}`,
        canUpdate: true,
        displayCommand: `npx skills update ${source.slug}`
      };
    }
    if (source.kind === 'well_known') {
      let origin = (source.lock.sourceBaseUrl ?? '').trim().toLowerCase();
      try {
        origin = new URL(source.lock.sourceBaseUrl ?? '').origin.toLowerCase();
      } catch {
        // Keep normalized fallback; executeUpdate will validate and report.
      }
      return {
        strategy: 'well_known',
        strategyLabel: 'Well-Known 制品源',
        lockKey: `well_known:${origin}`,
        canUpdate: true,
        displayCommand: `npx skills update ${source.slug}`
      };
    }
    const cli =
      hostMatch !== undefined
        ? detectCliCoupled(hostMatch.isSymlink, hostMatch.insideAllowedRoots, hostMatch.realDir)
        : null;
    if (cli !== null) {
      return {
        strategy: cli.strategy,
        strategyLabel: cli.strategyLabel,
        lockKey: `host:${resource.resourceId}`,
        canUpdate: hostMatch?.built !== undefined,
        displayCommand: cli.displayCommand
      };
    }
    return {
      strategy: 'host_directory',
      strategyLabel: '本机技能目录',
      lockKey: `host:${resource.resourceId}`,
      canUpdate: hostMatch?.built !== undefined,
      displayCommand: null
    };
  }

  async function evaluateResource(
    resource: ResourceSummary,
    lockEntries: readonly SkillLockEntry[],
    hostIndex: ReturnType<typeof createHostSkillIndex>,
    refresh: boolean,
    memo: {
      readonly gitHeads: Map<string, Promise<string>>;
      readonly wellKnownIndexes: Map<
        string,
        Promise<{
          readonly indexUrl: URL;
          readonly baseUrl: URL;
          readonly entries: readonly WellKnownIndexEntry[];
        }>
      >;
    }
  ): Promise<{ readonly info: SkillUpdateInfo; readonly fromCache: boolean }> {
    const slug = slugForResource(resource);
    const currentHash = skillPackageHash(resource) ?? '';
    const source = resolveSource(resource, lockEntries);
    const hostMatch = source.kind === 'local_created' ? undefined : hostIndex.find(slug, resource.name);
    const hostHash = hostMatch?.built?.packageHash ?? '';
    const lockFingerprint =
      source.kind === 'github'
        ? `gh:${source.lock.sourceUrl}:${source.lock.skillPath}:${source.lock.commit ?? ''}:${source.lock.skillFolderHash ?? ''}:${readOptionalString(resource.configuration.upstreamCommit) ?? ''}`
        : source.kind === 'well_known'
          ? `wk:${source.lock.sourceBaseUrl}:${source.lock.sourceUrl ?? ''}:${source.lock.wellKnownDigest ?? ''}:${readOptionalString(resource.configuration.wellKnownDigest) ?? ''}`
          : source.kind;
    const cacheKey = `${resource.resourceId}\0${resource.revision}\0${currentHash}\0${hostHash}\0${hostMatch?.errorReason ?? ''}\0${lockFingerprint}`;

    if (!refresh) {
      const cached = cache.get(cacheKey);
      if (cached !== undefined && now().getTime() < cached.expiresAtMs) {
        return { info: cached.info, fromCache: true };
      }
    }

    const checkedAt = now().toISOString();
    const storeCache = (info: SkillUpdateInfo): { readonly info: SkillUpdateInfo; readonly fromCache: boolean } => {
      for (const existingKey of cache.keys()) {
        if (existingKey.startsWith(`${resource.resourceId}\0`)) {
          cache.delete(existingKey);
        }
      }
      cache.set(cacheKey, { info, expiresAtMs: now().getTime() + cacheTtlMs });
      return { info, fromCache: false };
    };

    if (source.kind === 'local_created') {
      const ver = `r${resource.revision}`;
      return storeCache({
        resourceId: resource.resourceId,
        name: resource.name,
        skillSlug: slug,
        installedVersion: ver,
        latestVersion: ver,
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: 'local_created',
        strategyLabel: '本地自建',
        sourceLabel: null,
        displayCommand: null,
        reason: '工作台内自建技能，不检测外部更新。',
        checkedAt
      });
    }

    if (source.kind === 'github') {
      const { lock } = source;
      const sourceUrl = lock.sourceUrl!;
      const displayCommand = `npx skills update ${slug}`;
      const configCommit = readCommitSha(resource.configuration.upstreamCommit);
      const lockCommit = readCommitSha(lock.commit);
      const installedCommit = configCommit ?? lockCommit;
      const hostChanged =
        hostMatch?.built !== undefined &&
        hostHash !== currentHash &&
        !isHostStaleBehindUpstream(resource, lock, hostHash);
      let sourceLabel = lock.source ?? null;
      try {
        const parsedUrl = validateHttpsUrl(sourceUrl, 'github');
        sourceLabel ??= parsedUrl.pathname.replace(/^\/|\.git$/g, '') || parsedUrl.hostname;
        parseRepoSkillDir(lock.skillPath!);
      } catch (error) {
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: installedCommit?.slice(0, 7) ?? `r${resource.revision}`,
          latestVersion: null,
          status: 'check_failed',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: 'github',
          strategyLabel: 'GitHub 技能源',
          sourceLabel,
          displayCommand,
          reason: `GitHub 来源配置无效（${error instanceof BadSkillError ? error.reason : 'invalid'}）。`,
          checkedAt
        });
      }

      try {
        let headPromise = memo.gitHeads.get(sourceUrl);
        if (headPromise === undefined) {
          headPromise = probeGitHead(sourceUrl);
          memo.gitHeads.set(sourceUrl, headPromise);
        }
        const remoteHead = await headPromise;
        if (installedCommit !== undefined) {
          const updateAvailable = remoteHead !== installedCommit;
          return storeCache({
            resourceId: resource.resourceId,
            name: resource.name,
            skillSlug: slug,
            installedVersion: installedCommit.slice(0, 7),
            latestVersion: remoteHead.slice(0, 7),
            status: updateAvailable ? 'update_available' : 'up_to_date',
            updateAvailable,
            canOneClickUpdate: true,
            strategy: 'github',
            strategyLabel: 'GitHub 技能源',
            sourceLabel,
            displayCommand,
            reason: updateAvailable ? '远端仓库 HEAD 提交已更新。' : null,
            checkedAt
          });
        }
        const folderShort = lock.skillFolderHash?.slice(0, 7);
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: hostChanged
            ? `库内 r${resource.revision}`
            : folderShort || `库内 r${resource.revision}`,
          latestVersion: hostChanged ? '本机新版' : remoteHead.slice(0, 7),
          status: hostChanged ? 'update_available' : 'up_to_date',
          updateAvailable: hostChanged,
          canOneClickUpdate: true,
          strategy: 'github',
          strategyLabel: 'GitHub 技能源',
          sourceLabel,
          displayCommand,
          reason: hostChanged
            ? '本机技能目录内容已变更，可一键更新同步入库。'
            : '锁定文件未记录 commit，已比对本机目录；可点击更新拉取上游最新版本。',
          checkedAt
        });
      } catch (error) {
        const message = redactMessage(error instanceof Error ? error.message : String(error), 200);
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: installedCommit?.slice(0, 7) ?? `库内 r${resource.revision}`,
          latestVersion: null,
          status: 'check_failed',
          updateAvailable: false,
          canOneClickUpdate: true,
          strategy: 'github',
          strategyLabel: 'GitHub 技能源',
          sourceLabel,
          displayCommand,
          reason: `检查 GitHub 远端版本失败：${message}`,
          checkedAt
        });
      }
    }

    if (source.kind === 'well_known') {
      const { lock } = source;
      const sourceBaseUrl = lock.sourceBaseUrl!;
      const displayCommand = `npx skills update ${slug}`;
      const configDigest = normalizeDigest(resource.configuration.wellKnownDigest);
      const lockDigest = normalizeDigest(lock.wellKnownDigest);
      const installedDigest = configDigest ?? lockDigest;
      const hostChanged =
        hostMatch?.built !== undefined &&
        hostHash !== currentHash &&
        !isHostStaleBehindUpstream(resource, lock, hostHash);
      let sourceLabel = lock.source ?? null;
      try {
        const baseUrl = validateHttpsUrl(sourceBaseUrl, 'well_known_base');
        sourceLabel ??= baseUrl.hostname;
        if (lock.sourceUrl !== undefined) {
          validateHttpsUrl(lock.sourceUrl, 'well_known_archive');
        }
      } catch (error) {
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: shortDigest(installedDigest) ?? `库内 r${resource.revision}`,
          latestVersion: null,
          status: 'check_failed',
          updateAvailable: false,
          canOneClickUpdate: false,
          strategy: 'well_known',
          strategyLabel: 'Well-Known 制品源',
          sourceLabel,
          displayCommand,
          reason: `Well-Known 源地址无效（仅允许 HTTPS）：${error instanceof BadSkillError ? error.reason : 'invalid'}`,
          checkedAt
        });
      }

      try {
        let indexPromise = memo.wellKnownIndexes.get(sourceBaseUrl);
        if (indexPromise === undefined) {
          indexPromise = fetchWellKnownIndex(sourceBaseUrl);
          memo.wellKnownIndexes.set(sourceBaseUrl, indexPromise);
        }
        const index = await indexPromise;
        const entry = matchWellKnownEntry(index.entries, lock, slug, resource.name);
        const remoteDigest = entry?.digest ?? null;
        if (entry === undefined) {
          return storeCache({
            resourceId: resource.resourceId,
            name: resource.name,
            skillSlug: slug,
            installedVersion: shortDigest(installedDigest) ?? `库内 r${resource.revision}`,
            latestVersion: null,
            status: 'check_failed',
            updateAvailable: false,
            canOneClickUpdate: false,
            strategy: 'well_known',
            strategyLabel: 'Well-Known 制品源',
            sourceLabel,
            displayCommand,
            reason: '远端 Well-Known 索引中未找到该技能条目。',
            checkedAt
          });
        }
        const digestChanged =
          remoteDigest !== null && (installedDigest === null || remoteDigest !== installedDigest);
        const updateAvailable = digestChanged || hostChanged;
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: shortDigest(installedDigest) ?? `库内 r${resource.revision}`,
          latestVersion: digestChanged
            ? shortDigest(remoteDigest)
            : hostChanged
              ? '本机新版'
              : shortDigest(remoteDigest ?? installedDigest),
          status: updateAvailable ? 'update_available' : 'up_to_date',
          updateAvailable,
          canOneClickUpdate: true,
          strategy: 'well_known',
          strategyLabel: 'Well-Known 制品源',
          sourceLabel,
          displayCommand,
          reason: digestChanged
            ? '远端制品 SHA-256 摘要已更新。'
            : hostChanged
              ? '本机技能目录内容已变更，可一键同步入库。'
              : null,
          checkedAt
        });
      } catch (error) {
        const message = redactMessage(error instanceof Error ? error.message : String(error), 200);
        return storeCache({
          resourceId: resource.resourceId,
          name: resource.name,
          skillSlug: slug,
          installedVersion: shortDigest(installedDigest) ?? `库内 r${resource.revision}`,
          latestVersion: null,
          status: 'check_failed',
          updateAvailable: false,
          canOneClickUpdate: true,
          strategy: 'well_known',
          strategyLabel: 'Well-Known 制品源',
          sourceLabel,
          displayCommand,
          reason: `检查 Well-Known 技能源失败：${message}`,
          checkedAt
        });
      }
    }

    // host_directory / cli_coupled
    const meta = strategyMetaFor(source, hostMatch, resource);
    const sources = Array.isArray(resource.configuration.sources)
      ? resource.configuration.sources.filter((s): s is string => typeof s === 'string').join(' · ')
      : null;
    const installedVersion = `库内 r${resource.revision}`;
    if (hostMatch === undefined) {
      return storeCache({
        resourceId: resource.resourceId,
        name: resource.name,
        skillSlug: slug,
        installedVersion,
        latestVersion: null,
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: 'host_directory',
        strategyLabel: '本机技能目录',
        sourceLabel: sources || null,
        displayCommand: null,
        reason: '未在本机默认技能目录中找到对应源目录。',
        checkedAt
      });
    }
    if (hostMatch.built === undefined) {
      return storeCache({
        resourceId: resource.resourceId,
        name: resource.name,
        skillSlug: slug,
        installedVersion,
        latestVersion: null,
        status: 'check_failed',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: meta.strategy,
        strategyLabel: meta.strategyLabel,
        sourceLabel: sources || null,
        displayCommand: meta.displayCommand,
        reason: `无法读取本机技能目录（${hostMatch.errorReason ?? 'invalid'}）。`,
        checkedAt
      });
    }
    const updateAvailable = hostMatch.built.packageHash !== currentHash;
    return storeCache({
      resourceId: resource.resourceId,
      name: resource.name,
      skillSlug: slug,
      installedVersion,
      latestVersion: updateAvailable ? '本机新版' : installedVersion,
      status: updateAvailable ? 'update_available' : 'up_to_date',
      updateAvailable,
      canOneClickUpdate: true,
      strategy: meta.strategy,
      strategyLabel: meta.strategyLabel,
      sourceLabel: sources || null,
      displayCommand: meta.displayCommand,
      reason: updateAvailable
        ? meta.strategy === 'cli_coupled'
          ? '本机 CLI 附带技能目录已更新，可一键同步入库。'
          : '本机技能目录内容已变更，可一键同步入库。'
        : meta.strategy === 'cli_coupled'
          ? '与本机 CLI 附带目录一致。'
          : null,
      checkedAt
    });
  }

  async function listUpdates(opts?: { readonly refresh?: boolean }): Promise<SkillUpdatesListResult> {
    assertOpen();
    const refresh = opts?.refresh === true;
    const resources = (await catalog.service.listResources({ includeArchived: false })).filter(
      (resource) => resource.kind === 'skill' && !resource.archived
    );
    const lockEntries = readSkillLockMap(resolveHomeDir());
    const hostIndex = createHostSkillIndex(hostSkillDirectories);
    const memo = {
      gitHeads: new Map<string, Promise<string>>(),
      wellKnownIndexes: new Map<
        string,
        Promise<{
          readonly indexUrl: URL;
          readonly baseUrl: URL;
          readonly entries: readonly WellKnownIndexEntry[];
        }>
      >()
    };

    const evaluated = await Promise.all(
      resources.map((resource) => evaluateResource(resource, lockEntries, hostIndex, refresh, memo))
    );
    const items: Record<string, SkillUpdateInfo> = {};
    let allCached = resources.length > 0 && !refresh;
    for (const entry of evaluated) {
      items[entry.info.resourceId] = entry.info;
      if (!entry.fromCache) allCached = false;
    }
    return {
      items,
      jobs: getJobsSnapshot(),
      checkedAt: now().toISOString(),
      cached: allCached
    };
  }

  function invalidateResourceCache(resourceId: string): void {
    for (const key of cache.keys()) {
      if (key.startsWith(`${resourceId}\0`)) {
        cache.delete(key);
      }
    }
  }

  async function persistUpdatedSkill(
    resource: ResourceSummary,
    built: BuiltSkillPackage,
    configUpdate:
      | Readonly<Record<string, unknown>>
      | ((current: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>)
  ): Promise<{
    readonly resource: ResourceSummary;
    readonly updated: boolean;
    readonly updatedRoleIds: readonly string[];
  }> {
    let current = await catalog.service.getResource({ resourceId: resource.resourceId });
    if (current.archived) {
      throw new SkillUpdaterError(409, 'resource_archived', '该技能已归档，无法更新。');
    }
    const previousRevision = current.revision;
    const packageChanged = built.packageHash !== skillPackageHash(current);
    let nextConfig: Record<string, unknown>;
    if (typeof configUpdate === 'function') {
      nextConfig = { ...configUpdate(current.configuration) };
    } else {
      nextConfig = { ...current.configuration };
      for (const [key, value] of Object.entries(configUpdate)) {
        if (value === undefined) delete nextConfig[key];
        else nextConfig[key] = value;
      }
    }
    const configChanged = JSON.stringify(nextConfig) !== JSON.stringify(current.configuration);
    const nextDescription =
      built.description !== '' && built.description !== current.description
        ? built.description
        : undefined;

    if (packageChanged) {
      current = await catalog.service.saveResourcePackage(
        current.resourceId,
        current.revision,
        resourceManageContext(current),
        built.packageInput
      );
    }
    if (configChanged || nextDescription !== undefined) {
      current = await catalog.service.updateResource(current.resourceId, current.revision, {
        ...(nextDescription === undefined ? {} : { description: nextDescription }),
        ...(configChanged ? { configuration: nextConfig } : {})
      });
    }
    const updatedRoleIds =
      current.revision !== previousRevision
        ? await advanceMountedRoles(catalog, new Map([[current.resourceId, current.revision]]))
        : [];
    invalidateResourceCache(current.resourceId);
    return { resource: current, updated: packageChanged, updatedRoleIds };
  }

  async function executeGitHubUpdate(
    resource: ResourceSummary,
    lock: SkillLockEntry,
    slug: string,
    hostMatch: HostSkillMatch | undefined
  ): Promise<{
    readonly updated: boolean;
    readonly currentVersion: string;
    readonly currentRevision: number;
    readonly updatedRoleIds: readonly string[];
    readonly outputSummary: string;
  }> {
    const sourceUrl = validateHttpsUrl(lock.sourceUrl!, 'github').toString();
    const { skillDir, segments } = parseRepoSkillDir(lock.skillPath!);
    const installedCommit =
      readCommitSha(resource.configuration.upstreamCommit) ?? readCommitSha(lock.commit);

    const remoteHead = await probeGitHead(sourceUrl);
    if (installedCommit !== undefined && remoteHead === installedCommit) {
      return {
        updated: false,
        currentVersion: installedCommit.slice(0, 7),
        currentRevision: resource.revision,
        updatedRoleIds: [],
        outputSummary: `已是最新提交 ${installedCommit.slice(0, 7)}，无需重新拉取。`
      };
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'sidera-skill-update-'));
    chmodSync(tempDir, 0o700);
    const repoDir = path.join(tempDir, 'repo');
    const gitEnv = sanitizeGitEnv(baseEnv);
    const { controller, cleanup, didTimeout } = createScopedController(updateTimeoutMs);
    try {
      const cloneResult = await runCmd({
        command: 'git',
        args: [
          ...GIT_SAFE_ARGS,
          'clone',
          '--depth',
          '1',
          '--filter=blob:none',
          '--sparse',
          '--',
          sourceUrl,
          repoDir
        ],
        env: gitEnv,
        timeoutMs: updateTimeoutMs,
        signal: controller.signal
      });
      if (cloneResult.timedOut || didTimeout()) {
        throw new SkillUpdaterError(504, 'skill_update_timeout', '拉取 GitHub 技能仓库超时。');
      }
      if (cloneResult.exitCode !== 0) {
        throw new SkillUpdaterError(
          502,
          'skill_update_failed',
          redactMessage(cloneResult.stderr || cloneResult.stdout || 'git clone 失败', 400)
        );
      }

      if (skillDir !== '') {
        const sparseResult = await runCmd({
          command: 'git',
          args: [...GIT_SAFE_ARGS, '-C', repoDir, 'sparse-checkout', 'set', '--', skillDir],
          env: gitEnv,
          timeoutMs: updateTimeoutMs,
          signal: controller.signal
        });
        if (sparseResult.timedOut || didTimeout()) {
          throw new SkillUpdaterError(504, 'skill_update_timeout', '检出 GitHub 技能目录超时。');
        }
        if (sparseResult.exitCode !== 0) {
          throw new SkillUpdaterError(
            502,
            'skill_update_failed',
            redactMessage(
              sparseResult.stderr || sparseResult.stdout || 'git sparse-checkout 失败',
              400
            )
          );
        }
      }

      const revResult = await runCmd({
        command: 'git',
        args: ['--no-optional-locks', '-C', repoDir, 'rev-parse', 'HEAD'],
        env: gitEnv,
        timeoutMs: checkTimeoutMs,
        signal: controller.signal
      });
      const fetchedCommit =
        !revResult.timedOut && revResult.exitCode === 0
          ? (readCommitSha(revResult.stdout) ?? remoteHead)
          : remoteHead;

      const repoReal = realpathSync(repoDir);
      let cursor = repoReal;
      for (const segment of segments) {
        cursor = path.join(cursor, segment);
        if (!existsSync(cursor) || !insideRoot(repoReal, cursor)) {
          throw new BadSkillError('skill_path_missing_in_repo');
        }
        const stat = lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          throw new BadSkillError('symlink_inside_skill_not_allowed');
        }
        if (!stat.isDirectory()) {
          throw new BadSkillError('skill_path_not_directory');
        }
      }
      const targetDir = cursor;
      const built = buildSkillPackageFromDirectory(targetDir, slug);
      const priorConfigCommit = readCommitSha(resource.configuration.upstreamCommit);
      const currentHostHash = hostMatch?.built?.packageHash;
      const priorHostHash =
        priorConfigCommit === undefined
          ? (currentHostHash ??
            readOptionalString(resource.configuration.importedHostPackageHash) ??
            skillPackageHash(resource))
          : (readOptionalString(resource.configuration.importedHostPackageHash) ?? currentHostHash);
      const priorHostLockRef =
        priorConfigCommit === undefined
          ? (readCommitSha(lock.commit) ??
            readOptionalString(resource.configuration.importedHostLockRef))
          : readOptionalString(resource.configuration.importedHostLockRef);
      const persisted = await persistUpdatedSkill(resource, built, {
        upstreamCommit: fetchedCommit,
        packageHash: built.packageHash,
        ...(priorHostHash === undefined ? {} : { importedHostPackageHash: priorHostHash }),
        ...(priorHostLockRef === undefined ? {} : { importedHostLockRef: priorHostLockRef })
      });
      return {
        updated: persisted.updated,
        currentVersion: fetchedCommit.slice(0, 7),
        currentRevision: persisted.resource.revision,
        updatedRoleIds: persisted.updatedRoleIds,
        outputSummary: persisted.updated
          ? `已从 GitHub 拉取提交 ${fetchedCommit.slice(0, 7)} 并写入 r${persisted.resource.revision}（${built.fileCount} 个文件）。`
          : `远端提交 ${fetchedCommit.slice(0, 7)} 与库内文件内容一致，已记录提交信息。`
      };
    } catch (error) {
      if (error instanceof SkillUpdaterError) throw error;
      if (error instanceof BadSkillError) {
        throw new SkillUpdaterError(
          502,
          'skill_update_failed',
          `远端技能包校验失败（${error.reason}）。`
        );
      }
      if (didTimeout() || isAbortOrTimeoutError(error)) {
        throw new SkillUpdaterError(504, 'skill_update_timeout', '更新 GitHub 技能超时。');
      }
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        redactMessage(error instanceof Error ? error.message : String(error), 400)
      );
    } finally {
      cleanup();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async function executeWellKnownUpdate(
    resource: ResourceSummary,
    lock: SkillLockEntry,
    slug: string,
    hostMatch: HostSkillMatch | undefined
  ): Promise<{
    readonly updated: boolean;
    readonly currentVersion: string;
    readonly currentRevision: number;
    readonly updatedRoleIds: readonly string[];
    readonly outputSummary: string;
  }> {
    const configDigest = normalizeDigest(resource.configuration.wellKnownDigest);
    const lockDigest = normalizeDigest(lock.wellKnownDigest);
    const installedDigest = configDigest ?? lockDigest;
    const currentHash = skillPackageHash(resource);

    const index = await fetchWellKnownIndex(lock.sourceBaseUrl!);
    const entry = matchWellKnownEntry(index.entries, lock, slug, resource.name);
    const remoteDigest = entry?.digest ?? null;
    const digestChanged =
      remoteDigest !== null && (installedDigest === null || remoteDigest !== installedDigest);

    if (
      !digestChanged &&
      hostMatch?.built !== undefined &&
      hostMatch.built.packageHash !== currentHash &&
      !isHostStaleBehindUpstream(resource, lock, hostMatch.built.packageHash)
    ) {
      const hostBuilt = hostMatch.built;
      const persisted = await persistUpdatedSkill(resource, hostBuilt, (current) =>
        buildSyncedHostConfiguration(current, {
          packageHash: hostBuilt.packageHash,
          lock,
          syncFromLock: true
        })
      );
      return {
        updated: persisted.updated,
        currentVersion: `库内 r${persisted.resource.revision}`,
        currentRevision: persisted.resource.revision,
        updatedRoleIds: persisted.updatedRoleIds,
        outputSummary: `已从本机技能目录同步至 r${persisted.resource.revision}。`
      };
    }

    if (entry === undefined) {
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        '远端 Well-Known 索引中未找到该技能条目。'
      );
    }

    if (remoteDigest !== null && installedDigest !== null && remoteDigest === installedDigest) {
      return {
        updated: false,
        currentVersion: shortDigest(installedDigest) ?? `r${resource.revision}`,
        currentRevision: resource.revision,
        updatedRoleIds: [],
        outputSummary: '远端制品摘要未变化，无需更新。'
      };
    }

    let archiveUrl: URL;
    try {
      if (entry?.url) {
        const resolved = new URL(entry.url, index.indexUrl);
        if (resolved.protocol !== 'https:' || resolved.origin !== index.baseUrl.origin) {
          throw new BadSkillError('invalid_well_known_archive_origin');
        }
        archiveUrl = validateHttpsUrl(resolved.toString(), 'well_known_archive');
      } else if (lock.sourceUrl !== undefined) {
        archiveUrl = validateHttpsUrl(lock.sourceUrl, 'well_known_archive');
      } else {
        throw new BadSkillError('missing_well_known_archive_url');
      }
    } catch (error) {
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        `制品下载地址无效（${error instanceof BadSkillError ? error.reason : 'invalid'}）。`
      );
    }

    const archiveBytes = await downloadBoundedBytes(
      archiveUrl,
      updateTimeoutMs,
      MAX_ARCHIVE_BYTES,
      'application/gzip, application/octet-stream, */*'
    );
    const actualDigest = `sha256:${createHash('sha256').update(archiveBytes).digest('hex')}`;
    if (remoteDigest !== null && actualDigest !== remoteDigest) {
      throw new SkillUpdaterError(
        502,
        'skill_digest_mismatch',
        `SHA-256 校验失败：期望 ${shortDigest(remoteDigest)}，实际 ${shortDigest(actualDigest)}。`
      );
    }

    let built: BuiltSkillPackage;
    try {
      const files = extractTarGzSkillFiles(archiveBytes);
      built = buildSkillPackageFromFiles(files, { directoryName: slug, fallbackSlug: slug });
    } catch (error) {
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        `技能制品包解析或校验失败（${error instanceof BadSkillError ? error.reason : 'invalid'}）。`
      );
    }

    const currentHostHash = hostMatch?.built?.packageHash;
    const priorHostHash =
      configDigest === null
        ? (currentHostHash ??
          readOptionalString(resource.configuration.importedHostPackageHash) ??
          currentHash)
        : (readOptionalString(resource.configuration.importedHostPackageHash) ?? currentHostHash);
    const priorHostLockRef =
      configDigest === null
        ? (lockDigest ?? readOptionalString(resource.configuration.importedHostLockRef))
        : readOptionalString(resource.configuration.importedHostLockRef);
    const persisted = await persistUpdatedSkill(resource, built, {
      wellKnownDigest: actualDigest,
      packageHash: built.packageHash,
      ...(priorHostHash === undefined ? {} : { importedHostPackageHash: priorHostHash }),
      ...(priorHostLockRef === undefined ? {} : { importedHostLockRef: priorHostLockRef })
    });
    return {
      updated: persisted.updated,
      currentVersion: shortDigest(actualDigest) ?? `r${persisted.resource.revision}`,
      currentRevision: persisted.resource.revision,
      updatedRoleIds: persisted.updatedRoleIds,
      outputSummary: persisted.updated
        ? `已校验 SHA-256（${shortDigest(actualDigest)}）并更新至 r${persisted.resource.revision}（${built.fileCount} 个文件）。`
        : `制品内容与库内一致，已更新摘要记录（${shortDigest(actualDigest)}）。`
    };
  }

  async function executeHostUpdate(
    resource: ResourceSummary,
    hostMatch: HostSkillMatch | undefined
  ): Promise<{
    readonly updated: boolean;
    readonly currentVersion: string;
    readonly currentRevision: number;
    readonly updatedRoleIds: readonly string[];
    readonly outputSummary: string;
  }> {
    if (hostMatch === undefined) {
      throw new SkillUpdaterError(
        409,
        'skill_update_unsupported',
        '未在本机默认技能目录中找到对应源目录。'
      );
    }
    if (hostMatch.built === undefined) {
      throw new SkillUpdaterError(
        502,
        'skill_update_failed',
        `本机技能目录校验失败（${hostMatch.errorReason ?? 'invalid'}）。`
      );
    }
    const hostBuilt = hostMatch.built;
    const persisted = await persistUpdatedSkill(resource, hostBuilt, (current) =>
      buildSyncedHostConfiguration(current, {
        packageHash: hostBuilt.packageHash,
        lock: undefined,
        syncFromLock: false
      })
    );
    return {
      updated: persisted.updated,
      currentVersion: `库内 r${persisted.resource.revision}`,
      currentRevision: persisted.resource.revision,
      updatedRoleIds: persisted.updatedRoleIds,
      outputSummary: persisted.updated
        ? `已从本机目录同步至 r${persisted.resource.revision}（${hostMatch.built.fileCount} 个文件）。`
        : `本机目录内容与库内 r${persisted.resource.revision} 一致，无需更新。`
    };
  }

  async function executeQueuedTask(task: QueuedTask): Promise<{
    readonly updated: boolean;
    readonly currentVersion: string;
    readonly currentRevision: number;
    readonly updatedRoleIds: readonly string[];
    readonly outputSummary: string;
    readonly strategy: SkillUpdateStrategy;
    readonly strategyLabel: string;
    readonly displayCommand: string | null;
  }> {
    assertOpen();
    const resource = await catalog.service.getResource({ resourceId: task.resourceId });
    if (resource.kind !== 'skill') {
      throw new SkillUpdaterError(400, 'invalid_request', '该资源不是技能。');
    }
    if (resource.archived) {
      throw new SkillUpdaterError(409, 'resource_archived', '该技能已归档，无法更新。');
    }
    const lockEntries = readSkillLockMap(resolveHomeDir());
    const hostIndex = createHostSkillIndex(hostSkillDirectories);
    const source = resolveSource(resource, lockEntries);
    const slug = slugForResource(resource);
    const hostMatch = source.kind === 'local_created' ? undefined : hostIndex.find(slug, resource.name);
    const meta = strategyMetaFor(source, hostMatch, resource);
    if (!meta.canUpdate) {
      throw new SkillUpdaterError(409, 'skill_update_unsupported', '该技能暂不支持一键更新。');
    }

    if (source.kind === 'github') {
      const outcome = await executeGitHubUpdate(resource, source.lock, slug, hostMatch);
      return { ...outcome, strategy: meta.strategy, strategyLabel: meta.strategyLabel, displayCommand: meta.displayCommand };
    }
    if (source.kind === 'well_known') {
      const outcome = await executeWellKnownUpdate(resource, source.lock, slug, hostMatch);
      return { ...outcome, strategy: meta.strategy, strategyLabel: meta.strategyLabel, displayCommand: meta.displayCommand };
    }
    const outcome = await executeHostUpdate(resource, hostMatch);
    return { ...outcome, strategy: meta.strategy, strategyLabel: meta.strategyLabel, displayCommand: meta.displayCommand };
  }

  function pumpLockQueue(lockKey: string): void {
    if (closed || runningLocks.has(lockKey)) return;
    const queue = lockQueues.get(lockKey);
    if (!queue || queue.length === 0) {
      lockQueues.delete(lockKey);
      return;
    }
    const next = queue.shift()!;
    if (queue.length === 0) lockQueues.delete(lockKey);

    runningLocks.add(lockKey);
    const startedAtIso = now().toISOString();
    const startedAtMs = Date.now();
    const existing = jobsByResourceId.get(next.resourceId);
    if (existing && existing.jobId === next.jobId) {
      recordJob({ ...existing, status: 'running', startedAt: startedAtIso });
    }

    const runner = trackOperation(
      (async () => {
        try {
          const outcome = await executeQueuedTask(next);
          const finishedAtIso = now().toISOString();
          const currentSnap = jobsByResourceId.get(next.resourceId);
          const completed = recordJob({
            jobId: next.jobId,
            resourceId: next.resourceId,
            name: next.name,
            status: 'succeeded',
            strategy: outcome.strategy,
            strategyLabel: outcome.strategyLabel,
            lockKey,
            previousVersion: next.previousVersion,
            targetVersion: outcome.currentVersion,
            currentVersion: outcome.currentVersion,
            previousRevision: next.previousRevision,
            currentRevision: outcome.currentRevision,
            updated: outcome.updated,
            updatedRoleIds: outcome.updatedRoleIds,
            displayCommand: outcome.displayCommand ?? currentSnap?.displayCommand ?? null,
            outputSummary: outcome.outputSummary,
            errorCode: null,
            errorMessage: null,
            queuedAt: currentSnap?.queuedAt ?? startedAtIso,
            startedAt: currentSnap?.startedAt ?? startedAtIso,
            finishedAt: finishedAtIso,
            durationMs: Math.max(0, Date.now() - startedAtMs)
          });
          next.resolve(completed);
        } catch (error) {
          const finishedAtIso = now().toISOString();
          const currentSnap = jobsByResourceId.get(next.resourceId);
          const statusCode =
            error instanceof SkillUpdaterError
              ? error.statusCode
              : error instanceof CatalogModuleError && error.code === 'resource_not_found'
                ? 404
                : isAbortOrTimeoutError(error)
                  ? 504
                  : 502;
          const errorCode =
            error instanceof SkillUpdaterError
              ? error.code
              : error instanceof CatalogModuleError
                ? error.code
                : statusCode === 504
                  ? 'skill_update_timeout'
                  : 'skill_update_failed';
          const errorMessage = redactMessage(
            error instanceof Error ? error.message : String(error),
            500
          );
          const failedSnap = recordJob({
            jobId: next.jobId,
            resourceId: next.resourceId,
            name: next.name,
            status: 'failed',
            strategy: next.strategy,
            strategyLabel: next.strategyLabel,
            lockKey,
            previousVersion: next.previousVersion,
            targetVersion: currentSnap?.targetVersion ?? null,
            currentVersion: null,
            previousRevision: next.previousRevision,
            currentRevision: null,
            updated: false,
            updatedRoleIds: [],
            displayCommand: currentSnap?.displayCommand ?? null,
            outputSummary: '',
            errorCode,
            errorMessage,
            queuedAt: currentSnap?.queuedAt ?? startedAtIso,
            startedAt: currentSnap?.startedAt ?? startedAtIso,
            finishedAt: finishedAtIso,
            durationMs: Math.max(0, Date.now() - startedAtMs)
          });
          next.reject(new SkillUpdaterError(statusCode, errorCode, errorMessage, failedSnap));
        } finally {
          if (activeJobsByResourceId.get(next.resourceId)?.jobId === next.jobId) {
            activeJobsByResourceId.delete(next.resourceId);
          }
          runningLocks.delete(lockKey);
          pumpLockQueue(lockKey);
        }
      })()
    );
    void runner;
  }

  function findCachedInfo(resourceId: string): SkillUpdateInfo | undefined {
    for (const [key, entry] of cache.entries()) {
      if (key.startsWith(`${resourceId}\0`)) return entry.info;
    }
    return undefined;
  }

  function previousVersionFor(resource: ResourceSummary, source: ResolvedSource): string {
    const cached = findCachedInfo(resource.resourceId);
    if (cached !== undefined) return cached.installedVersion;
    if (source.kind === 'github') {
      const sha = readCommitSha(resource.configuration.upstreamCommit) ?? readCommitSha(source.lock.commit);
      return sha?.slice(0, 7) ?? `库内 r${resource.revision}`;
    }
    if (source.kind === 'well_known') {
      const digest =
        normalizeDigest(resource.configuration.wellKnownDigest) ??
        normalizeDigest(source.lock.wellKnownDigest);
      return shortDigest(digest) ?? `库内 r${resource.revision}`;
    }
    return `库内 r${resource.revision}`;
  }

  function enqueueUpdate(
    resource: ResourceSummary,
    source: ResolvedSource,
    meta: {
      readonly strategy: SkillUpdateStrategy;
      readonly strategyLabel: string;
      readonly lockKey: string;
      readonly displayCommand: string | null;
    }
  ): { readonly job: SkillUpdateJobSnapshot; readonly promise: Promise<SkillUpdateJobSnapshot> } {
    const jobId = randomUUID();
    const queuedAt = now().toISOString();
    const cached = findCachedInfo(resource.resourceId);
    const previousVersion = previousVersionFor(resource, source);
    const targetVersion = cached?.updateAvailable ? cached.latestVersion : null;

    let resolveJob!: (snapshot: SkillUpdateJobSnapshot) => void;
    let rejectJob!: (error: unknown) => void;
    const promise = new Promise<SkillUpdateJobSnapshot>((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });

    activeJobsByResourceId.set(resource.resourceId, { jobId, promise });

    const initialJob: SkillUpdateJobSnapshot = {
      jobId,
      resourceId: resource.resourceId,
      name: resource.name,
      status: 'queued',
      strategy: meta.strategy,
      strategyLabel: meta.strategyLabel,
      lockKey: meta.lockKey,
      previousVersion,
      targetVersion,
      currentVersion: null,
      previousRevision: resource.revision,
      currentRevision: null,
      updated: false,
      updatedRoleIds: [],
      displayCommand: meta.displayCommand,
      outputSummary: '',
      errorCode: null,
      errorMessage: null,
      queuedAt,
      startedAt: null,
      finishedAt: null,
      durationMs: null
    };

    if (runningLocks.has(meta.lockKey)) {
      recordJob(initialJob);
    } else {
      jobsByResourceId.set(resource.resourceId, initialJob);
    }

    let queue = lockQueues.get(meta.lockKey);
    if (queue === undefined) {
      queue = [];
      lockQueues.set(meta.lockKey, queue);
    }
    queue.push({
      jobId,
      resourceId: resource.resourceId,
      name: resource.name,
      strategy: meta.strategy,
      strategyLabel: meta.strategyLabel,
      lockKey: meta.lockKey,
      previousVersion,
      previousRevision: resource.revision,
      resolve: resolveJob,
      reject: rejectJob
    });

    pumpLockQueue(meta.lockKey);
    return { job: jobsByResourceId.get(resource.resourceId) ?? initialJob, promise };
  }

  async function loadActiveSkill(resourceId: string): Promise<ResourceSummary> {
    const resource = await catalog.service.getResource({ resourceId });
    if (resource.kind !== 'skill') {
      throw new SkillUpdaterError(400, 'invalid_request', '该资源不是技能。');
    }
    if (resource.archived) {
      throw new SkillUpdaterError(409, 'resource_archived', '该技能已归档，无法更新。');
    }
    return resource;
  }

  async function updateSkill(resourceId: string): Promise<SkillUpdateJobSnapshot> {
    assertOpen();
    const resource = await loadActiveSkill(resourceId);
    const lockEntries = readSkillLockMap(resolveHomeDir());
    const hostIndex = createHostSkillIndex(hostSkillDirectories);
    const source = resolveSource(resource, lockEntries);
    const slug = slugForResource(resource);
    const hostMatch = source.kind === 'local_created' ? undefined : hostIndex.find(slug, resource.name);
    const meta = strategyMetaFor(source, hostMatch, resource);
    if (!meta.canUpdate || meta.lockKey === null) {
      throw new SkillUpdaterError(409, 'skill_update_unsupported', '该技能暂不支持一键更新。');
    }
    if (activeJobsByResourceId.has(resourceId)) {
      throw new SkillUpdaterError(
        409,
        'skill_update_in_progress',
        '该技能正在更新中，请等待当前任务完成后重试。'
      );
    }
    assertOpen();
    const { promise } = enqueueUpdate(resource, source, {
      strategy: meta.strategy,
      strategyLabel: meta.strategyLabel,
      lockKey: meta.lockKey,
      displayCommand: meta.displayCommand
    });
    return promise;
  }

  async function updateBatch(opts?: SkillBatchUpdateOptions): Promise<SkillBatchUpdateResult> {
    assertOpen();
    let targetIds: string[];
    if (opts?.resourceIds !== undefined) {
      targetIds = [...new Set(opts.resourceIds)];
    } else {
      const checked = await listUpdates({ refresh: false });
      targetIds = Object.values(checked.items)
        .filter((info) => info.updateAvailable && info.canOneClickUpdate)
        .map((info) => info.resourceId);
    }
    if (targetIds.length === 0) return { jobs: [] };

    assertOpen();
    const resources: ResourceSummary[] = [];
    for (const id of targetIds) {
      resources.push(await loadActiveSkill(id));
    }
    assertOpen();
    const lockEntries = readSkillLockMap(resolveHomeDir());
    const hostIndex = createHostSkillIndex(hostSkillDirectories);
    const jobs: SkillUpdateJobSnapshot[] = [];

    for (const resource of resources) {
      if (activeJobsByResourceId.has(resource.resourceId)) {
        const snapshot = jobsByResourceId.get(resource.resourceId);
        if (snapshot !== undefined) {
          jobs.push(snapshot);
          continue;
        }
      }
      const source = resolveSource(resource, lockEntries);
      const slug = slugForResource(resource);
      const hostMatch = source.kind === 'local_created' ? undefined : hostIndex.find(slug, resource.name);
      const meta = strategyMetaFor(source, hostMatch, resource);
      if (!meta.canUpdate || meta.lockKey === null) {
        const ts = now().toISOString();
        jobs.push(
          recordJob({
            jobId: randomUUID(),
            resourceId: resource.resourceId,
            name: resource.name,
            status: 'failed',
            strategy: meta.strategy,
            strategyLabel: meta.strategyLabel,
            lockKey: null,
            previousVersion: previousVersionFor(resource, source),
            targetVersion: null,
            currentVersion: null,
            previousRevision: resource.revision,
            currentRevision: null,
            updated: false,
            updatedRoleIds: [],
            displayCommand: meta.displayCommand,
            outputSummary: '',
            errorCode: 'skill_update_unsupported',
            errorMessage: '该技能暂不支持一键更新。',
            queuedAt: ts,
            startedAt: ts,
            finishedAt: ts,
            durationMs: 0
          })
        );
        continue;
      }
      const { job, promise } = enqueueUpdate(resource, source, {
        strategy: meta.strategy,
        strategyLabel: meta.strategyLabel,
        lockKey: meta.lockKey,
        displayCommand: meta.displayCommand
      });
      void promise.catch(() => undefined);
      jobs.push(job);
    }
    return { jobs };
  }

  async function close(): Promise<void> {
    closed = true;
    for (const controller of activeAbortControllers) {
      controller.abort();
    }
    activeAbortControllers.clear();

    const closedError = new SkillUpdaterError(
      503,
      'skill_updater_closed',
      'Skill updater is closing.'
    );
    for (const queue of lockQueues.values()) {
      for (const task of queue) {
        if (activeJobsByResourceId.get(task.resourceId)?.jobId === task.jobId) {
          activeJobsByResourceId.delete(task.resourceId);
        }
        task.reject(closedError);
      }
    }
    lockQueues.clear();

    if (activeOperations.size > 0) {
      await Promise.allSettled([...activeOperations]);
    }
    cache.clear();
  }

  return {
    listUpdates: (opts) => trackOperation(listUpdates(opts)),
    updateSkill: (resourceId) => trackOperation(updateSkill(resourceId)),
    updateBatch: (opts) => trackOperation(updateBatch(opts)),
    getJobsSnapshot,
    close
  };
}

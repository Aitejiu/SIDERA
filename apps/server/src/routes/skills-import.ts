import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  CatalogModuleError,
  type CatalogModule,
  type ResourceRef,
  type ResourceSummary,
  type RoleSummary
} from '@sidera/catalog';
import {
  extractSkillFrontmatterMetadata,
  rewriteSkillFrontmatterName,
  validateSkillPackage,
  type SkillPackageInput
} from '@sidera/runtime';

import {
  BadSkillError,
  SKILL_NAME_PATTERN,
  SkillUpdaterError,
  advanceMountedRoles,
  buildSyncedHostConfiguration,
  collectSkillFiles,
  createSkillUpdater,
  findLockEntry,
  insideRoot,
  isHostStaleBehindUpstream,
  lockUpstreamRef,
  normalizeSkillSlug,
  readSkillLockMap,
  resourceManageContext,
  type CollectedSkillFile,
  type CreateSkillUpdaterOptions,
  type SkillLockEntry,
  type SkillUpdater
} from '../skill-updater.js';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SKILL_NAME = SKILL_NAME_PATTERN;

export interface HostSkillDirectory {
  readonly source: string;
  readonly path: string;
}

export type HostSkillDirectoryInput = string | HostSkillDirectory;

export interface DiscoveredHostSkillDto {
  readonly key: string;
  readonly name: string;
  readonly skillSlug: string;
  readonly description: string;
  readonly sources: readonly string[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly packageHash: string;
  readonly importable: boolean;
  readonly skipReason?: string;
  readonly status: 'new' | 'already_up_to_date' | 'update_available';
  readonly existingResourceId?: string;
}

interface DiscoveredHostSkill extends DiscoveredHostSkillDto {
  readonly packageInput?: SkillPackageInput;
}

type CollectedFile = CollectedSkillFile;
const BadSkill = BadSkillError;

function expandDirectory(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return path.resolve(value);
}

export function defaultHostSkillDirectories(
  home: string = os.homedir()
): readonly HostSkillDirectory[] {
  return [
    { source: 'agents', path: path.join(home, '.agents', 'skills') },
    { source: 'claude', path: path.join(home, '.claude', 'skills') },
    { source: 'codex', path: path.join(home, '.codex', 'skills') },
    { source: 'antigravity', path: path.join(home, '.gemini', 'antigravity-cli', 'skills') },
    { source: 'gemini', path: path.join(home, '.gemini', 'config', 'skills') }
  ];
}

function isLegacyDefaultHostSkillDirectories(
  input: readonly HostSkillDirectoryInput[],
  home: string
): boolean {
  const legacy: readonly HostSkillDirectory[] = [
    { source: 'agents', path: path.join(home, '.agents', 'skills') },
    { source: 'claude', path: path.join(home, '.claude', 'skills') },
    { source: 'codex', path: path.join(home, '.codex', 'skills') },
    { source: 'gemini', path: path.join(home, '.gemini', 'config', 'skills') }
  ];
  if (input.length !== legacy.length) return false;
  return legacy.every((expected, index) => {
    const actual = input[index];
    return (
      actual !== undefined &&
      typeof actual !== 'string' &&
      actual.source === expected.source &&
      path.resolve(actual.path) === path.resolve(expected.path)
    );
  });
}

function normalizeHostDirectories(
  input: readonly HostSkillDirectoryInput[] | undefined
): readonly HostSkillDirectory[] {
  const home = os.homedir();
  if (input === undefined || isLegacyDefaultHostSkillDirectories(input, home)) {
    return defaultHostSkillDirectories(home);
  }
  return input.map((entry, index) => {
    if (typeof entry === 'string') {
      return { source: `source-${index + 1}`, path: expandDirectory(entry) };
    }
    return { source: entry.source, path: expandDirectory(entry.path) };
  });
}

const slugify = normalizeSkillSlug;

const MISSING_FRONTMATTER_NAME = '__sidera_missing_skill_frontmatter_name__';

function rewriteFrontmatterName(content: string, name: string): string {
  return rewriteSkillFrontmatterName(content, name);
}

function hasUpstreamTracking(config: Readonly<Record<string, unknown>>): boolean {
  return (
    config.upstreamCommit !== undefined ||
    config.wellKnownDigest !== undefined ||
    config.importedHostLockRef !== undefined ||
    config.importedHostPackageHash !== undefined
  );
}

function findExistingSkill(
  resources: readonly ResourceSummary[],
  skillSlug: string,
  displayName: string,
  packageHash: string,
  lockEntries?: readonly SkillLockEntry[]
): {
  readonly status: 'new' | 'already_up_to_date' | 'update_available';
  readonly existingResourceId?: string;
} {
  const matches = resources
    .filter((resource) => resource.kind === 'skill' && !resource.archived)
    .filter(
      (resource) =>
        resource.configuration.skillSlug === skillSlug ||
        resource.name === displayName ||
        resource.name === skillSlug
    );
  if (matches.length === 0) return { status: 'new' };
  const existing = matches.find((resource) => resource.package !== undefined) ?? matches[0]!;
  const existingHash =
    existing.package !== undefined && 'packageHash' in existing.package
      ? existing.package.packageHash
      : undefined;
  if (existingHash === packageHash) {
    return { status: 'already_up_to_date', existingResourceId: existing.resourceId };
  }
  if (lockEntries !== undefined) {
    const lock = findLockEntry(lockEntries, skillSlug, displayName);
    if (isHostStaleBehindUpstream(existing, lock, packageHash)) {
      return { status: 'already_up_to_date', existingResourceId: existing.resourceId };
    }
  }
  return {
    status: 'update_available',
    existingResourceId: existing.resourceId
  };
}

async function discoverHostSkills(
  catalog: CatalogModule,
  directories: readonly HostSkillDirectory[],
  lockEntries: readonly SkillLockEntry[]
): Promise<readonly DiscoveredHostSkill[]> {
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

  const byRealDirectory = new Map<string, Set<string>>();
  const escapedByCandidate = new Map<string, { readonly name: string; readonly source: string }>();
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
      const candidate = path.join(directory.path, entry.name);
      let realSkillDir: string;
      let isSymlink = false;
      try {
        const stat = lstatSync(candidate);
        isSymlink = stat.isSymbolicLink();
        if (isSymlink || stat.isDirectory()) {
          realSkillDir = realpathSync(candidate);
        } else {
          continue;
        }
        if (!statSync(realSkillDir).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isSymlink && !allowedRealRoots.some((root) => insideRoot(root, realSkillDir))) {
        if (!escapedByCandidate.has(candidate)) {
          escapedByCandidate.set(candidate, { name: entry.name, source: directory.source });
        }
        continue;
      }
      const sources = byRealDirectory.get(realSkillDir) ?? new Set<string>();
      sources.add(directory.source);
      byRealDirectory.set(realSkillDir, sources);
    }
  }

  const resources = await catalog.service.listResources({ includeArchived: false });
  const discovered: DiscoveredHostSkill[] = [];
  for (const [candidate, escaped] of [...escapedByCandidate.entries()].sort(([left], [right]) =>
    left.localeCompare(right, 'en')
  )) {
    const key = createHash('sha256').update(`escaped:\0${candidate}`).digest('hex').slice(0, 16);
    discovered.push({
      key,
      name: escaped.name,
      skillSlug: slugify(escaped.name) || `skill-${key.slice(0, 6)}`,
      description: '',
      sources: [escaped.source],
      fileCount: 0,
      totalBytes: 0,
      packageHash: '',
      importable: false,
      skipReason: 'symlink_escapes_allowed_roots',
      status: 'new'
    });
  }
  for (const [realSkillDir, sourceSet] of [...byRealDirectory.entries()].sort(([left], [right]) =>
    left.localeCompare(right, 'en')
  )) {
    const key = createHash('sha256').update(realSkillDir).digest('hex').slice(0, 16);
    const directoryName = path.basename(realSkillDir);
    const sources = [...sourceSet].sort((left, right) => left.localeCompare(right, 'en'));
    let files: CollectedFile[];
    try {
      files = collectSkillFiles(realSkillDir);
    } catch (error) {
      const reason =
        error instanceof BadSkill ? error.reason : 'skill_directory_unreadable';
      discovered.push({
        key,
        name: directoryName,
        skillSlug: slugify(directoryName) || `skill-${key.slice(0, 6)}`,
        description: '',
        sources,
        fileCount: 0,
        totalBytes: 0,
        packageHash: '',
        importable: false,
        skipReason: reason,
        status: 'new'
      });
      continue;
    }
    const rootFile = files.find((file) => file.path === 'SKILL.md');
    if (rootFile === undefined || rootFile.encoding !== 'utf8') {
      discovered.push({
        key,
        name: directoryName,
        skillSlug: slugify(directoryName) || `skill-${key.slice(0, 6)}`,
        description: '',
        sources,
        fileCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
        packageHash: '',
        importable: false,
        skipReason: 'missing_skill_md',
        status: 'new'
      });
      continue;
    }
    const rawMetadata = extractSkillFrontmatterMetadata(
      rootFile.content,
      MISSING_FRONTMATTER_NAME
    );
    const rawName =
      rawMetadata.name === MISSING_FRONTMATTER_NAME ? undefined : rawMetadata.name;
    const displayName = rawName ?? directoryName;
    const skillSlug =
      slugify(displayName) || slugify(directoryName) || `skill-${key.slice(0, 6)}`;
    const description = rawMetadata.description.trim().slice(0, 4_000);
    const needsRewrite = rawName === undefined || !SKILL_NAME.test(rawName);
    const packageFiles = files.map((file) =>
      needsRewrite && file.path === 'SKILL.md'
        ? {
            path: file.path,
            encoding: file.encoding,
            content: rewriteFrontmatterName(file.content, skillSlug)
          }
        : { path: file.path, encoding: file.encoding, content: file.content }
    );
    const packageInput: SkillPackageInput = {
      format: 'sidera-skill-v1',
      files: packageFiles
    };
    try {
      const validated = validateSkillPackage(packageInput);
      const existing = findExistingSkill(
        resources,
        skillSlug,
        displayName,
        validated.manifest.packageHash,
        lockEntries
      );
      discovered.push({
        key,
        name: displayName,
        skillSlug,
        description,
        sources,
        fileCount: validated.manifest.files.length,
        totalBytes: validated.manifest.totalBytes,
        packageHash: validated.manifest.packageHash,
        importable: true,
        status: existing.status,
        ...(existing.existingResourceId === undefined
          ? {}
          : { existingResourceId: existing.existingResourceId }),
        packageInput
      });
    } catch {
      discovered.push({
        key,
        name: displayName,
        skillSlug,
        description,
        sources,
        fileCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
        packageHash: '',
        importable: false,
        skipReason: 'skill_package_invalid',
        status: 'new'
      });
    }
  }
  return discovered;
}

async function directorySkill(
  catalog: CatalogModule,
  realSkillDir: string
): Promise<DiscoveredHostSkill & { readonly packageInput: SkillPackageInput }> {
  const files = collectSkillFiles(realSkillDir);
  const rootFile = files.find((file) => file.path === 'SKILL.md');
  if (rootFile === undefined || rootFile.encoding !== 'utf8') {
    throw new BadSkill('missing_skill_md');
  }
  const directoryName = path.basename(realSkillDir);
  const rawMetadata = extractSkillFrontmatterMetadata(
    rootFile.content,
    MISSING_FRONTMATTER_NAME
  );
  const rawName =
    rawMetadata.name === MISSING_FRONTMATTER_NAME ? undefined : rawMetadata.name;
  const displayName = rawName ?? directoryName;
  const skillSlug =
    slugify(displayName) || slugify(directoryName) || `skill-${createHash('sha256').update(realSkillDir).digest('hex').slice(0, 6)}`;
  const description = rawMetadata.description.trim().slice(0, 4_000);
  const needsRewrite = rawName === undefined || !SKILL_NAME.test(rawName);
  const packageFiles = files.map((file) =>
    needsRewrite && file.path === 'SKILL.md'
      ? {
          path: file.path,
          encoding: file.encoding,
          content: rewriteFrontmatterName(file.content, skillSlug)
        }
      : { path: file.path, encoding: file.encoding, content: file.content }
  );
  const packageInput: SkillPackageInput = {
    format: 'sidera-skill-v1',
    files: packageFiles
  };
  const validated = validateSkillPackage(packageInput);
  const resources = await catalog.service.listResources({ includeArchived: false });
  const existing = findExistingSkill(
    resources,
    skillSlug,
    displayName,
    validated.manifest.packageHash
  );
  return {
    key: createHash('sha256').update(realSkillDir).digest('hex').slice(0, 16),
    name: displayName,
    skillSlug,
    description,
    sources: ['local-directory'],
    fileCount: validated.manifest.files.length,
    totalBytes: validated.manifest.totalBytes,
    packageHash: validated.manifest.packageHash,
    importable: true,
    status: existing.status,
    ...(existing.existingResourceId === undefined
      ? {}
      : { existingResourceId: existing.existingResourceId }),
    packageInput
  };
}

function publicDto(skill: DiscoveredHostSkill): DiscoveredHostSkillDto {
  return {
    key: skill.key,
    name: skill.name,
    skillSlug: skill.skillSlug,
    description: skill.description,
    sources: skill.sources,
    fileCount: skill.fileCount,
    totalBytes: skill.totalBytes,
    packageHash: skill.packageHash,
    importable: skill.importable,
    ...(skill.skipReason === undefined ? {} : { skipReason: skill.skipReason }),
    status: skill.status,
    ...(skill.existingResourceId === undefined
      ? {}
      : { existingResourceId: skill.existingResourceId })
  };
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CatalogModuleError('invalid_request', 'Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function assertKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) {
      throw new CatalogModuleError('invalid_request', `Request contains unknown field '${key}'.`);
    }
  }
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CatalogModuleError('invalid_request', `'${field}' must be a non-empty string.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new CatalogModuleError('invalid_request', `'${field}' must be a boolean.`);
  }
  return value;
}

const manageContext = resourceManageContext;

export interface SkillImportRoutesOptions {
  readonly homeDir?: string;
  readonly skillUpdater?: SkillUpdater;
  readonly skillUpdaterOptions?: Omit<
    CreateSkillUpdaterOptions,
    'catalog' | 'hostSkillDirectories'
  >;
}

function parseUpdatesRefreshQuery(query: unknown): boolean {
  if (query === undefined || query === null) return false;
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new CatalogModuleError('invalid_request', 'Invalid query parameters.');
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'refresh') {
      throw new CatalogModuleError('invalid_request', `Query contains unknown parameter '${key}'.`);
    }
  }
  const value = record.refresh;
  if (value === undefined || value === '0' || value === 'false' || value === false) return false;
  if (value === '1' || value === 'true' || value === true) return true;
  throw new CatalogModuleError('invalid_request', "'refresh' must be 1, 0, true, or false.");
}

async function withSkillUpdaterError<T>(
  reply: FastifyReply,
  fn: () => Promise<T>
): Promise<T | FastifyReply> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SkillUpdaterError) {
      return reply.code(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.job === undefined ? {} : { data: error.job })
      });
    }
    throw error;
  }
}

export function registerSkillImportRoutes(
  app: FastifyInstance,
  catalog: CatalogModule,
  hostSkillDirectories?: readonly HostSkillDirectoryInput[],
  options?: SkillImportRoutesOptions
): void {
  const directories = normalizeHostDirectories(hostSkillDirectories);
  const configuredHomeDir = options?.homeDir ?? options?.skillUpdaterOptions?.homeDir;
  const resolveHomeDir = () => configuredHomeDir ?? os.homedir();
  const ownedUpdater = options?.skillUpdater === undefined;
  const skillUpdater =
    options?.skillUpdater ??
    createSkillUpdater({
      catalog,
      hostSkillDirectories: directories,
      ...options?.skillUpdaterOptions,
      ...(configuredHomeDir === undefined ? {} : { homeDir: configuredHomeDir })
    });
  if (ownedUpdater) {
    app.addHook('onClose', async () => {
      await skillUpdater.close();
    });
  }

  app.get('/api/skills/updates', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const refresh = parseUpdatesRefreshQuery(request.query);
    return withSkillUpdaterError(reply, async () => ({
      data: await skillUpdater.listUpdates({ refresh })
    }));
  });

  app.post('/api/skills/updates/batch', async (request, reply) => {
    const body = request.body === undefined ? {} : bodyObject(request.body);
    assertKeys(body, ['resourceIds']);
    let resourceIds: string[] | undefined;
    if (body.resourceIds !== undefined) {
      if (!Array.isArray(body.resourceIds) || body.resourceIds.length > 500) {
        throw new CatalogModuleError(
          'invalid_request',
          "'resourceIds' must be an array of at most 500 skill UUIDs."
        );
      }
      resourceIds = [];
      for (const raw of body.resourceIds) {
        const id = stringValue(raw, 'resourceIds[]');
        if (!UUID.test(id)) {
          throw new CatalogModuleError('invalid_request', "Each entry in 'resourceIds' must be a UUID.");
        }
        if (!resourceIds.includes(id)) resourceIds.push(id);
      }
    }
    return withSkillUpdaterError(reply, async () => ({
      data: await skillUpdater.updateBatch(
        resourceIds === undefined ? undefined : { resourceIds }
      )
    }));
  });

  app.post('/api/skills/:resourceId/update', async (request, reply) => {
    const resourceId = (request.params as { resourceId?: string }).resourceId ?? '';
    if (!UUID.test(resourceId)) {
      throw new CatalogModuleError('invalid_request', "'resourceId' must be a UUID.");
    }
    const body = request.body === undefined ? {} : bodyObject(request.body);
    assertKeys(body, []);
    return withSkillUpdaterError(reply, async () => ({
      data: await skillUpdater.updateSkill(resourceId)
    }));
  });

  app.get('/api/skills/host-discovered', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const lockEntries = readSkillLockMap(resolveHomeDir());
    return {
      data: (await discoverHostSkills(catalog, directories, lockEntries)).map(publicDto)
    };
  });

  app.post('/api/skills/import-host', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['keys', 'roleId', 'syncMountedRoles']);
    const rawKeys = body.keys;
    if (!Array.isArray(rawKeys) || rawKeys.length < 1 || rawKeys.length > 500) {
      throw new CatalogModuleError('invalid_request', "'keys' must contain 1-500 non-empty keys.");
    }
    const keys: string[] = [];
    for (const raw of rawKeys) {
      const key = stringValue(raw, 'keys[]');
      if (!keys.includes(key)) keys.push(key);
    }
    const roleId =
      body.roleId === undefined ? undefined : stringValue(body.roleId, 'roleId');
    if (roleId !== undefined && !UUID.test(roleId)) {
      throw new CatalogModuleError('invalid_request', "'roleId' must be a UUID.");
    }
    const syncMountedRoles =
      body.syncMountedRoles === undefined
        ? true
        : optionalBoolean(body.syncMountedRoles, 'syncMountedRoles');
    let targetRole: RoleSummary | undefined;
    if (roleId !== undefined) {
      targetRole = await catalog.service.getRole({ roleId });
      if (targetRole.archived) {
        throw new CatalogModuleError(
          'forbidden',
          'The target role is archived.',
          'role_archived'
        );
      }
    }

    const lockEntries = readSkillLockMap(resolveHomeDir());
    const discovered = await discoverHostSkills(catalog, directories, lockEntries);
    const byKey = new Map(discovered.map((skill) => [skill.key, skill]));
    const selected: Array<DiscoveredHostSkill & { readonly packageInput: SkillPackageInput }> = [];
    for (const key of keys) {
      const skill = byKey.get(key);
      if (skill === undefined) {
        throw new CatalogModuleError('invalid_request', `Host skill '${key}' was not found.`);
      }
      if (!skill.importable || skill.packageInput === undefined) {
        throw new CatalogModuleError(
          'invalid_request',
          `Host skill '${skill.name}' cannot be imported (${skill.skipReason ?? 'invalid'}).`
        );
      }
      selected.push(skill as DiscoveredHostSkill & { readonly packageInput: SkillPackageInput });
    }

    const imported: ResourceSummary[] = [];
    const advanced: ResourceSummary[] = [];
    const counts = { created: 0, updated: 0, upToDate: 0 };
    for (const skill of selected) {
      const packageInput = skill.packageInput;
      let summary: ResourceSummary;
      if (skill.status === 'already_up_to_date' && skill.existingResourceId !== undefined) {
        summary = await catalog.service.getResource({
          resourceId: skill.existingResourceId
        });
        counts.upToDate += 1;
        imported.push(summary);
        continue;
      }
      if (skill.status === 'update_available' && skill.existingResourceId !== undefined) {
        summary = await catalog.service.getResource({
          resourceId: skill.existingResourceId
        });
        const lock = findLockEntry(lockEntries, skill.skillSlug, skill.name);
        if (isHostStaleBehindUpstream(summary, lock, skill.packageHash)) {
          counts.upToDate += 1;
          imported.push(summary);
          continue;
        }
        const nextConfig =
          lock !== undefined || hasUpstreamTracking(summary.configuration)
            ? buildSyncedHostConfiguration(summary.configuration, {
                packageHash: skill.packageHash,
                lock,
                syncFromLock: true
              })
            : undefined;
        const configChanged =
          nextConfig !== undefined &&
          JSON.stringify(nextConfig) !== JSON.stringify(summary.configuration);
        if (summary.description !== skill.description || configChanged) {
          summary = await catalog.service.updateResource(summary.resourceId, summary.revision, {
            ...(summary.description === skill.description
              ? {}
              : { description: skill.description }),
            ...(configChanged ? { configuration: nextConfig } : {})
          });
        }
        const saved = await catalog.service.saveResourcePackage(
          summary.resourceId,
          summary.revision,
          manageContext(summary),
          packageInput
        );
        counts.updated += 1;
        advanced.push(saved);
        imported.push(saved);
        continue;
      }
      const lock = findLockEntry(lockEntries, skill.skillSlug, skill.name);
      const initialLockRef = lockUpstreamRef(lock);
      const created = await catalog.service.createResource({
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        ownership: { kind: 'shared' },
        configuration: {
          importedFromHost: true,
          skillSlug: skill.skillSlug,
          sources: skill.sources,
          ...(lock === undefined
            ? {}
            : {
                packageHash: skill.packageHash,
                importedHostPackageHash: skill.packageHash,
                ...(initialLockRef === undefined ? {} : { importedHostLockRef: initialLockRef })
              })
        }
      });
      const saved = await catalog.service.saveResourcePackage(
        created.resourceId,
        created.revision,
        manageContext(created),
        packageInput
      );
      counts.created += 1;
      imported.push(saved);
    }

    let updatedRole: RoleSummary | undefined;
    if (roleId !== undefined && targetRole !== undefined) {
      const byResourceId = new Map<string, { readonly resourceId: string; readonly revision: number }>();
      for (const ref of targetRole.resources) {
        const previous = byResourceId.get(ref.resourceId);
        if (previous === undefined || ref.revision > previous.revision) {
          byResourceId.set(ref.resourceId, ref);
        }
      }
      for (const resource of imported) {
        const previous = byResourceId.get(resource.resourceId);
        if (previous === undefined || resource.revision >= previous.revision) {
          byResourceId.set(resource.resourceId, {
            resourceId: resource.resourceId,
            revision: resource.revision
          });
        }
      }
      updatedRole = await catalog.service.updateRole(roleId, targetRole.revision, {
        resources: [...byResourceId.values()]
      });
    }

    if (syncMountedRoles && advanced.length > 0) {
      const latestRevisions = new Map(
        advanced.map((resource) => [resource.resourceId, resource.revision] as const)
      );
      await advanceMountedRoles(
        catalog,
        latestRevisions,
        roleId === undefined ? undefined : { excludeRoleId: roleId }
      );
    }

    return {
      data: {
        imported,
        counts,
        ...(updatedRole === undefined ? {} : { role: updatedRole })
      }
    };
  });

  app.post('/api/skills/import-directory', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['directory', 'roleId']);
    const rawDirectory = stringValue(body.directory, 'directory');
    const resolved = path.resolve(rawDirectory);
    if (
      !path.isAbsolute(rawDirectory) ||
      resolved === path.parse(resolved).root
    ) {
      throw new CatalogModuleError(
        'invalid_request',
        "'directory' must be an absolute non-root directory path."
      );
    }
    let realDirectory: string;
    try {
      const info = lstatSync(resolved);
      if (!info.isDirectory() && !info.isSymbolicLink()) {
        throw new Error('not_directory');
      }
      realDirectory = realpathSync(resolved);
      if (realDirectory === path.parse(realDirectory).root) {
        throw new CatalogModuleError(
          'invalid_request',
          "'directory' must be an absolute non-root directory path."
        );
      }
      if (!statSync(realDirectory).isDirectory()) throw new Error('not_directory');
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw new CatalogModuleError(
        'invalid_request',
        "'directory' must be an existing directory."
      );
    }
    const roleId =
      body.roleId === undefined ? undefined : stringValue(body.roleId, 'roleId');
    if (roleId !== undefined && !UUID.test(roleId)) {
      throw new CatalogModuleError('invalid_request', "'roleId' must be a UUID.");
    }
    let selected: DiscoveredHostSkill & { readonly packageInput: SkillPackageInput };
    try {
      selected = await directorySkill(catalog, realDirectory);
    } catch (error) {
      const reason = error instanceof BadSkill ? error.reason : 'skill_package_invalid';
      throw new CatalogModuleError(
        'invalid_request',
        `Skill directory cannot be imported (${reason}).`,
        reason
      );
    }

    let targetRole: RoleSummary | undefined;
    if (roleId !== undefined) {
      targetRole = await catalog.service.getRole({ roleId });
      if (targetRole.archived) {
        throw new CatalogModuleError(
          'forbidden',
          'The target role is archived.',
          'role_archived'
        );
      }
    }

    let imported: ResourceSummary;
    let counts: { created: number; updated: number; upToDate: number };
    if (selected.status === 'already_up_to_date' && selected.existingResourceId !== undefined) {
      imported = await catalog.service.getResource({
        resourceId: selected.existingResourceId
      });
      counts = { created: 0, updated: 0, upToDate: 1 };
    } else if (selected.status === 'update_available' && selected.existingResourceId !== undefined) {
      let summary = await catalog.service.getResource({
        resourceId: selected.existingResourceId
      });
      const nextConfig = hasUpstreamTracking(summary.configuration)
        ? buildSyncedHostConfiguration(summary.configuration, {
            packageHash: selected.packageHash,
            lock: undefined,
            syncFromLock: false
          })
        : undefined;
      const configChanged =
        nextConfig !== undefined &&
        JSON.stringify(nextConfig) !== JSON.stringify(summary.configuration);
      if (summary.description !== selected.description || configChanged) {
        summary = await catalog.service.updateResource(summary.resourceId, summary.revision, {
          ...(summary.description === selected.description
            ? {}
            : { description: selected.description }),
          ...(configChanged ? { configuration: nextConfig } : {})
        });
      }
      imported = await catalog.service.saveResourcePackage(
        summary.resourceId,
        summary.revision,
        manageContext(summary),
        selected.packageInput
      );
      counts = { created: 0, updated: 1, upToDate: 0 };
    } else {
      const created = await catalog.service.createResource({
        kind: 'skill',
        name: selected.name,
        description: selected.description,
        ownership: { kind: 'shared' },
        configuration: {
          importedFromHost: true,
          skillSlug: selected.skillSlug,
          sources: selected.sources
        }
      });
      imported = await catalog.service.saveResourcePackage(
        created.resourceId,
        created.revision,
        manageContext(created),
        selected.packageInput
      );
      counts = { created: 1, updated: 0, upToDate: 0 };
    }

    let updatedRole: RoleSummary | undefined;
    if (roleId !== undefined && targetRole !== undefined) {
      const byResourceId = new Map<string, ResourceRef>();
      for (const ref of targetRole.resources) {
        const previous = byResourceId.get(ref.resourceId);
        if (previous === undefined || ref.revision > previous.revision) {
          byResourceId.set(ref.resourceId, ref);
        }
      }
      byResourceId.set(imported.resourceId, {
        resourceId: imported.resourceId,
        revision: imported.revision
      });
      updatedRole = await catalog.service.updateRole(roleId, targetRole.revision, {
        resources: [...byResourceId.values()]
      });
    }

    if (counts.updated > 0) {
      await advanceMountedRoles(
        catalog,
        new Map([[imported.resourceId, imported.revision]]),
        roleId === undefined ? undefined : { excludeRoleId: roleId }
      );
    }

    return {
      data: {
        imported: [imported],
        counts,
        ...(updatedRole === undefined ? {} : { role: updatedRole })
      }
    };
  });
}

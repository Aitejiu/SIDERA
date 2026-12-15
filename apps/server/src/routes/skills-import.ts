import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import {
  CatalogModuleError,
  type CatalogModule,
  type ResourceRef,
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

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SKILL_NAME =
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:::[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const SKIPPED_NAMES = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  '.DS_Store'
]);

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

interface CollectedFile extends ResourceSourceFile {
  readonly bytes: number;
}

class BadSkill extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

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

function skipName(name: string): boolean {
  return SKIPPED_NAMES.has(name);
}

function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

const MISSING_FRONTMATTER_NAME = '__sidera_missing_skill_frontmatter_name__';

function rewriteFrontmatterName(content: string, name: string): string {
  return rewriteSkillFrontmatterName(content, name);
}

function insideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function collectSkillFiles(realSkillDir: string): CollectedFile[] {
  const files: CollectedFile[] = [];
  let totalBytes = 0;
  const visit = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name, 'en')
    );
    for (const entry of entries) {
      if (skipName(entry.name)) continue;
      const fullPath = path.join(directory, entry.name);
      if (!insideRoot(realSkillDir, fullPath)) {
        throw new BadSkill('symlink_inside_skill_not_allowed');
      }
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new BadSkill('symlink_inside_skill_not_allowed');
      }
      if (stat.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!stat.isFile()) continue;
      if (files.length + 1 > SKILL_LIMITS.maxFiles || stat.size > SKILL_LIMITS.maxFileBytes) {
        throw new BadSkill('skill_package_too_large');
      }
      totalBytes += stat.size;
      if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
        throw new BadSkill('skill_package_too_large');
      }
      const relativePath = path.relative(realSkillDir, fullPath).split(path.sep).join('/');
      const bytes = readFileSync(fullPath);
      const text = bytes.toString('utf8');
      const utf8 = Buffer.from(text, 'utf8').equals(bytes) && !text.includes('\u0000');
      files.push(
        utf8
          ? { path: relativePath, encoding: 'utf8', content: text, bytes: bytes.length }
          : {
              path: relativePath,
              encoding: 'base64',
              content: bytes.toString('base64'),
              bytes: bytes.length
            }
      );
    }
  };
  visit(realSkillDir);
  return files;
}

function findExistingSkill(
  resources: readonly ResourceSummary[],
  skillSlug: string,
  displayName: string,
  packageHash: string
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
  return {
    status: existingHash === packageHash ? 'already_up_to_date' : 'update_available',
    existingResourceId: existing.resourceId
  };
}

async function discoverHostSkills(
  catalog: CatalogModule,
  directories: readonly HostSkillDirectory[]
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
        validated.manifest.packageHash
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

function manageContext(resource: ResourceSummary): {
  readonly actor: 'local-owner';
  readonly action: 'manage';
  readonly roleId?: string;
} {
  return {
    actor: 'local-owner',
    action: 'manage',
    ...(resource.ownership?.kind === 'role' ? { roleId: resource.ownership.roleId } : {})
  };
}

export function registerSkillImportRoutes(
  app: FastifyInstance,
  catalog: CatalogModule,
  hostSkillDirectories?: readonly HostSkillDirectoryInput[]
): void {
  const directories = normalizeHostDirectories(hostSkillDirectories);

  app.get('/api/skills/host-discovered', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return {
      data: (await discoverHostSkills(catalog, directories)).map(publicDto)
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

    const discovered = await discoverHostSkills(catalog, directories);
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
        if (summary.description !== skill.description) {
          summary = await catalog.service.updateResource(summary.resourceId, summary.revision, {
            description: skill.description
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
      const created = await catalog.service.createResource({
        kind: 'skill',
        name: skill.name,
        description: skill.description,
        ownership: { kind: 'shared' },
        configuration: {
          importedFromHost: true,
          skillSlug: skill.skillSlug,
          sources: skill.sources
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
      const roles = await catalog.service.listRoles({ includeArchived: false });
      for (const role of roles) {
        // The explicitly targeted role was updated above in one revision.
        if (role.roleId === roleId) continue;
        const upgraded = upgradedResourceRefs(role.resources, latestRevisions);
        if (upgraded === undefined) continue;
        try {
          await catalog.service.updateRole(role.roleId, role.revision, {
            resources: upgraded
          });
        } catch (error) {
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
        }
      }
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
      if (summary.description !== selected.description) {
        summary = await catalog.service.updateResource(summary.resourceId, summary.revision, {
          description: selected.description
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

    return {
      data: {
        imported: [imported],
        counts,
        ...(updatedRole === undefined ? {} : { role: updatedRole })
      }
    };
  });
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

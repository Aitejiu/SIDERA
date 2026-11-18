import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

import {
  validateMcpDefinition,
  validateSkillPackage,
  SKILL_LIMITS,
  type McpDefinitionRead,
  type SkillPackageManifest,
  type SkillPackageRead,
  type ValidatedMcpDefinition,
  type ValidatedSkillPackage
} from '@workbench/runtime';

import { CatalogModuleError } from './contracts.js';
import type { ResourceBodyFields } from './store.js';

const COMMIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MAX_MANIFEST_BYTES =
  SKILL_LIMITS.maxFiles * (SKILL_LIMITS.maxPathBytes + 512) + 4096;

function storeError(reason: string, message: string): CatalogModuleError {
  return new CatalogModuleError('resource_store_unavailable', message, reason);
}
function packageMissing(message = 'The resource package is not available.'): CatalogModuleError {
  return new CatalogModuleError('resource_package_missing', message, 'resource_package_missing');
}
function packageDamaged(message = 'The resource package failed its integrity check.'): CatalogModuleError {
  return new CatalogModuleError('resource_package_damaged', message, 'resource_package_damaged');
}

function safeChild(root: string, relative: string): string {
  const target = path.resolve(root, relative);
  const base = path.resolve(root);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw packageDamaged('Package path escaped its owned root.');
  }
  return target;
}

function assertRealDirectory(target: string): void {
  const stat = lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw packageDamaged();
}
function assertRealFile(target: string): void {
  const stat = lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw packageDamaged();
}
function assertOwnedComponents(base: string, relative: string): void {
  const target = safeChild(base, relative);
  const segments = relative.split('/');
  let cursor = base;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) throw packageDamaged();
    if (cursor !== target && !stat.isDirectory()) throw packageDamaged();
    if (cursor === target && !stat.isFile()) throw packageDamaged();
  }
}
function parseManifest(value: string): SkillPackageManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw packageDamaged();
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { format?: unknown }).format !== 'workbench-skill-v1' ||
    (parsed as { root?: unknown }).root !== 'SKILL.md' ||
    !Array.isArray((parsed as { files?: unknown }).files) ||
    typeof (parsed as { packageHash?: unknown }).packageHash !== 'string'
  ) {
    throw packageDamaged();
  }
  const manifest = parsed as SkillPackageManifest;
  if (!DIGEST.test(manifest.packageHash)) throw packageDamaged();
  if (
    manifest.files.length < 1 ||
    manifest.files.length > SKILL_LIMITS.maxFiles ||
    !Number.isInteger(manifest.totalBytes) ||
    manifest.totalBytes < 0 ||
    manifest.totalBytes > SKILL_LIMITS.maxTotalBytes
  ) {
    throw packageDamaged();
  }
  let total = 0;
  for (const entry of manifest.files) {
    if (
      typeof entry.path !== 'string' ||
      Buffer.byteLength(entry.path, 'utf8') > SKILL_LIMITS.maxPathBytes ||
      (entry.encoding !== 'utf8' && entry.encoding !== 'base64') ||
      !Number.isInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > SKILL_LIMITS.maxFileBytes ||
      typeof entry.sha256 !== 'string' ||
      !DIGEST.test(entry.sha256)
    ) {
      throw packageDamaged();
    }
    total += entry.size;
  }
  if (total !== manifest.totalBytes) throw packageDamaged();
  return manifest;
}

export class ResourcePackageStore {
  readonly #root: string;

  constructor(root: string) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) {
      throw storeError('resource_root_invalid', 'resourceRoot must be an absolute path.');
    }
    this.#root = path.resolve(root);
  }

  get root(): string {
    return this.#root;
  }

  saveSkillPackage(validated: ValidatedSkillPackage): ResourceBodyFields {
    const commitId = randomUUID();
    const staging = path.join(this.#root, '.staging', commitId);
    const final = path.join(this.#root, 'commits', commitId);
    try {
      mkdirSync(path.join(staging, 'files'), { recursive: true, mode: 0o700 });
      for (const file of validated.files) {
        const target = safeChild(path.join(staging, 'files'), file.path);
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, file.bytes, { mode: 0o600 });
      }
      writeFileSync(
        path.join(staging, 'manifest.json'),
        `${JSON.stringify(validated.manifest, null, 2)}\n`,
        { mode: 0o600 }
      );
      mkdirSync(path.join(this.#root, 'commits'), { recursive: true, mode: 0o700 });
      if (existsSync(final)) throw storeError('commit_exists', 'The package commit already exists.');
      renameSync(staging, final);
      return {
        bodyKind: 'skill',
        bodyJson: JSON.stringify(validated.manifest),
        bodyDigest: validated.manifest.packageHash,
        commitId,
        totalBytes: validated.manifest.totalBytes,
        fileCount: validated.manifest.files.length
      };
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      rmSync(final, { recursive: true, force: true });
      if (error instanceof CatalogModuleError) throw error;
      throw storeError('resource_package_write_failed', 'The resource package could not be written.');
    }
  }

  saveMcpDefinition(validated: ValidatedMcpDefinition): ResourceBodyFields {
    return {
      bodyKind: 'mcp',
      bodyJson: JSON.stringify(validated.definition),
      bodyDigest: validated.digest
    };
  }

  discard(body: ResourceBodyFields | undefined): void {
    if (!body?.commitId || !COMMIT_ID.test(body.commitId)) return;
    rmSync(path.join(this.#root, 'commits', body.commitId), { recursive: true, force: true });
  }

  readSkill(body: ResourceBodyFields): SkillPackageRead {
    if (!body.commitId || !COMMIT_ID.test(body.commitId)) throw packageMissing();
    const commits = path.join(this.#root, 'commits');
    const commit = path.join(commits, body.commitId);
    if (!existsSync(commit)) throw packageMissing();
    try {
      assertRealDirectory(commits);
      assertRealDirectory(commit);
      const expected = parseManifest(body.bodyJson);
      if (
        expected.packageHash !== body.bodyDigest ||
        expected.totalBytes !== body.totalBytes ||
        expected.files.length !== body.fileCount
      ) {
        throw packageDamaged();
      }
      const manifestPath = path.join(commit, 'manifest.json');
      assertRealFile(manifestPath);
      if (lstatSync(manifestPath).size > MAX_MANIFEST_BYTES) throw packageDamaged();
      const disk = parseManifest(readFileSync(manifestPath, 'utf8'));
      if (JSON.stringify(disk) !== body.bodyJson) throw packageDamaged();
      const filesDir = path.join(commit, 'files');
      assertRealDirectory(filesDir);
      const files: { path: string; encoding: 'utf8' | 'base64'; content: string }[] = [];
      for (const entry of expected.files) {
        assertOwnedComponents(filesDir, entry.path);
        const target = safeChild(filesDir, entry.path);
        const stat = lstatSync(target);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.size) {
          throw packageDamaged();
        }
        const bytes = readFileSync(target);
        const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
        if (digest !== entry.sha256) throw packageDamaged();
        const content = entry.encoding === 'utf8' ? bytes.toString('utf8') : bytes.toString('base64');
        files.push({ path: entry.path, encoding: entry.encoding, content });
      }
      const validated = validateSkillPackage({ format: 'workbench-skill-v1', files });
      if (
        validated.manifest.packageHash !== body.bodyDigest ||
        validated.manifest.packageHash !== expected.packageHash ||
        validated.manifest.totalBytes !== body.totalBytes
      ) {
        throw packageDamaged();
      }
      return {
        manifest: validated.manifest,
        files: validated.files.map((file) => ({
          path: file.path,
          encoding: file.encoding,
          content: file.content
        }))
      };
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw packageDamaged();
    }
  }

  readMcp(body: ResourceBodyFields): McpDefinitionRead {
    try {
      const parsed = JSON.parse(body.bodyJson) as unknown;
      const validated = validateMcpDefinition(parsed);
      if (validated.digest !== body.bodyDigest) throw packageDamaged();
      return {
        definition: validated.definition,
        digest: validated.digest,
        credentialIds: validated.credentialIds
      };
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw packageDamaged();
    }
  }

  read(body: ResourceBodyFields): SkillPackageRead | McpDefinitionRead {
    if (body.bodyKind === 'skill') return this.readSkill(body);
    return this.readMcp(body);
  }
}

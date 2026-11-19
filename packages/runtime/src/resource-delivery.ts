import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';

import type {
  McpPin,
  RuntimePreparationResourceSnapshot,
  RuntimeResourceReader,
  RuntimeSecretReader,
  SkillPin
} from './contracts.js';
import {
  validateMcpDefinition,
  validateSkillPackage,
  type McpDefinitionRead,
  type SkillPackageRead,
  type ValidatedMcpDefinition,
  type ValidatedSkillPackage
} from './resource-content.js';
import { checkMacosObserver } from './process-observer.js';

export const RESOURCE_DELIVERY_VERSION = 'workbench-runtime-resource-delivery-v2';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const BASE_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL'] as const;

export interface PinnedResources {
  readonly skills: readonly SkillPin[];
  readonly mcp: readonly McpPin[];
  readonly refs: readonly {
    readonly resourceId: string;
    readonly revision: number;
    readonly digest: string;
    readonly kind: 'skill' | 'mcp';
  }[];
}

export interface ValidatedSkillResource {
  readonly pin: SkillPin;
  readonly package: ValidatedSkillPackage;
  readonly nativeName: string;
}

export interface ValidatedMcpResource {
  readonly pin: McpPin;
  readonly definition: ValidatedMcpDefinition;
  readonly nativeName: string;
}

export interface ValidatedResourceSelection {
  readonly skills: readonly ValidatedSkillResource[];
  readonly mcp: readonly ValidatedMcpResource[];
}

export interface McpCredentialFact {
  readonly resourceId: string;
  readonly revision: number;
  readonly credentialId: string;
  readonly version: number;
  readonly field: string;
}

export interface McpSecretValue {
  readonly field: string;
  readonly key: string;
  readonly slot: string;
  readonly value: string;
}

export interface McpSecretRead {
  readonly byResource: ReadonlyMap<string, readonly McpSecretValue[]>;
  readonly facts: readonly McpCredentialFact[];
  readonly sourceEnv: Readonly<Record<string, string>>;
}

export interface SkillDeliveryExpectation {
  readonly resourceId: string;
  readonly revision: number;
  readonly nativeName: string;
  readonly path: string;
  readonly sourceDigest: string;
  readonly deliveryDigest: string;
}

export interface McpDeliveryExpectation {
  readonly resourceId: string;
  readonly revision: number;
  readonly nativeName: string;
  readonly enabled: boolean;
  readonly transport: 'stdio' | 'http';
}

export interface ResourceDeliveryArtifacts {
  readonly configSkills?: readonly string[];
  readonly configMcp?: Readonly<Record<string, unknown>>;
  readonly allowSkills: readonly string[];
  readonly allowMcp: readonly string[];
  readonly sourceEnv: Readonly<Record<string, string>>;
  readonly skillExpectations: readonly SkillDeliveryExpectation[];
  readonly mcpExpectations: readonly McpDeliveryExpectation[];
  readonly snapshotResources: RuntimePreparationResourceSnapshot['resources'];
}

function invalid(reason: string): Error {
  return new Error(`resource_delivery_invalid:${reason}`);
}

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalid(field);
  }
  return value;
}

function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(field);
  return value;
}

function digest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DIGEST_PATTERN.test(value)) throw invalid(field);
  return value;
}

export function ownedName(
  kind: 'skill' | 'mcp',
  scopeId: string,
  resourceId: string,
  revision: number
): string {
  const suffix = createHash('sha256')
    .update(`${scopeId}:${resourceId}:${revision}:${kind}`)
    .digest('hex')
    .slice(0, 16);
  return `owned-${kind}-${suffix}`;
}

export function normalizePinnedResources(
  skills: readonly SkillPin[],
  mcp: readonly McpPin[],
  scopeId: string,
  roleRevision: number
): PinnedResources {
  if (!Array.isArray(skills) || !Array.isArray(mcp)) throw invalid('pins');
  if (!Number.isInteger(roleRevision) || roleRevision < 1) throw invalid('roleRevision');
  const seen = new Set<string>();
  const refs: { resourceId: string; revision: number; digest: string; kind: 'skill' | 'mcp' }[] = [];
  const normalizedSkills = skills.map((pin) => {
    const resourceId = uuid(pin.resourceId, 'skill.resourceId');
    const revision = positiveInteger(pin.revision, 'skill.revision');
    const sourceDigest = digest(pin.digest, 'skill.digest');
    if (typeof pin.name !== 'string' || pin.name.length === 0) throw invalid('skill.name');
    const key = `skill:${resourceId}@${revision}`;
    if (seen.has(key)) throw invalid('duplicate_skill');
    seen.add(key);
    refs.push({ resourceId, revision, digest: sourceDigest, kind: 'skill' });
    return { ...pin, resourceId, revision, digest: sourceDigest };
  });
  const normalizedMcp = mcp.map((pin) => {
    const resourceId = uuid(pin.resourceId, 'mcp.resourceId');
    const revision = positiveInteger(pin.revision, 'mcp.revision');
    const sourceDigest = digest(pin.digest, 'mcp.digest');
    if (pin.transport !== 'stdio' && pin.transport !== 'http') throw invalid('mcp.transport');
    if (typeof pin.name !== 'string' || pin.name.length === 0) throw invalid('mcp.name');
    const key = `mcp:${resourceId}@${revision}`;
    if (seen.has(key)) throw invalid('duplicate_mcp');
    seen.add(key);
    refs.push({ resourceId, revision, digest: sourceDigest, kind: 'mcp' });
    return { ...pin, resourceId, revision, digest: sourceDigest };
  });
  return { skills: normalizedSkills, mcp: normalizedMcp, refs };
}

function pinKey(kind: 'skill' | 'mcp', pin: { resourceId?: string; revision?: number }): string {
  return `${kind}:${pin.resourceId}@${pin.revision}`;
}

function validateSkillPin(
  pin: SkillPin,
  body: SkillPackageRead
): { readonly pin: SkillPin; readonly package: ValidatedSkillPackage } {
  if (!Array.isArray(body.files) || body.files.length === 0) throw invalid('skill.files');
  const validated = validateSkillPackage({
    format: 'workbench-skill-v1',
    files: body.files.map((file) => ({
      path: file.path,
      encoding: file.encoding,
      content: file.content
    }))
  });
  if (validated.manifest.packageHash !== pin.digest) throw invalid('skill.digest_mismatch');
  if (body.manifest?.packageHash !== undefined && body.manifest.packageHash !== pin.digest) {
    throw invalid('skill.manifest_mismatch');
  }
  return { pin, package: validated };
}

function validateMcpPin(
  pin: McpPin,
  body: McpDefinitionRead
): { readonly pin: McpPin; readonly definition: ValidatedMcpDefinition } {
  const validated = validateMcpDefinition(body.definition);
  if (validated.digest !== pin.digest) throw invalid('mcp.digest_mismatch');
  if (validated.definition.transport !== pin.transport) throw invalid('mcp.transport_mismatch');
  if (
    pin.enabled !== undefined &&
    validated.definition.enabled !== pin.enabled
  ) {
    throw invalid('mcp.enabled_mismatch');
  }
  if (pin.credentialIds !== undefined) {
    const expected = [...new Set(pin.credentialIds)].sort();
    const actual = [...validated.credentialIds].sort();
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
      throw invalid('mcp.credential_mismatch');
    }
  }
  return { pin, definition: validated };
}

export async function readPinnedResources(input: {
  readonly reader: RuntimeResourceReader;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly roleRevision: number;
  readonly skills: readonly SkillPin[];
  readonly mcp: readonly McpPin[];
}): Promise<ValidatedResourceSelection> {
  const pins = normalizePinnedResources(
    input.skills,
    input.mcp,
    input.scopeId,
    input.roleRevision
  );
  const result = await input.reader.read(
    {
      actor: 'local-owner',
      runtimeId: input.runtimeId,
      scopeId: input.scopeId,
      roleRevision: input.roleRevision
    },
    { skills: pins.skills, mcp: pins.mcp }
  );
  if (
    !result ||
    !Array.isArray(result.skills) ||
    !Array.isArray(result.mcp) ||
    result.skills.length !== pins.skills.length ||
    result.mcp.length !== pins.mcp.length
  ) {
    throw invalid('reader_count');
  }
  const skillBodies = new Map<string, SkillPackageRead>();
  for (const item of result.skills) {
    const key = pinKey('skill', item.pin);
    if (skillBodies.has(key)) throw invalid('reader_duplicate_skill');
    skillBodies.set(key, item.package);
  }
  const mcpBodies = new Map<string, McpDefinitionRead>();
  for (const item of result.mcp) {
    const key = pinKey('mcp', item.pin);
    if (mcpBodies.has(key)) throw invalid('reader_duplicate_mcp');
    mcpBodies.set(key, item.definition);
  }
  const skills = pins.skills.map((pin) => {
    const body = skillBodies.get(pinKey('skill', pin));
    if (!body) throw invalid('reader_missing_skill');
    const validated = validateSkillPin(pin, body);
    return { ...validated, nativeName: ownedName('skill', input.scopeId, pin.resourceId!, pin.revision!) };
  });
  const mcp = pins.mcp.map((pin) => {
    const body = mcpBodies.get(pinKey('mcp', pin));
    if (!body) throw invalid('reader_missing_mcp');
    const validated = validateMcpPin(pin, body);
    return { ...validated, nativeName: ownedName('mcp', input.scopeId, pin.resourceId!, pin.revision!) };
  });
  return { skills, mcp };
}

function secretSlot(input: {
  readonly scopeId: string;
  readonly resourceId: string;
  readonly revision: number;
  readonly field: string;
  readonly credentialId: string;
  readonly version: number;
}): string {
  const suffix = createHash('sha256')
    .update(
      `${input.scopeId}:${input.resourceId}:${input.revision}:${input.field}:` +
        `${input.credentialId}:${input.version}`
    )
    .digest('hex')
    .slice(0, 20);
  return `WORKBENCH_MCP_SLOT_${suffix}`;
}

function secretEntries(definition: ValidatedMcpDefinition): readonly {
  readonly field: string;
  readonly key: string;
  readonly credentialId: string;
}[] {
  const result: { field: string; key: string; credentialId: string }[] = [];
  const environment = definition.definition.transport === 'stdio' ? definition.definition.environment : undefined;
  if (environment) {
    for (const [key, value] of Object.entries(environment)) {
      if (value.kind === 'secret') {
        result.push({ field: `environment.${key}`, key, credentialId: value.credentialId });
      }
    }
  }
  if (definition.definition.transport === 'http') {
    for (const [key, value] of Object.entries(definition.definition.headers ?? {})) {
      if (value.kind === 'secret') {
        result.push({ field: `headers.${key}`, key, credentialId: value.credentialId });
      }
    }
  }
  return result;
}

export async function readMcpSecrets(input: {
  readonly secretReader: RuntimeSecretReader;
  readonly scopeId: string;
  readonly roleRevision: number;
  readonly mcp: readonly ValidatedMcpResource[];
}): Promise<McpSecretRead> {
  const byResource = new Map<string, McpSecretValue[]>();
  const facts: McpCredentialFact[] = [];
  const sourceEnv: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const resource of input.mcp) {
    const values: McpSecretValue[] = [];
    const entries = resource.definition.definition.enabled ? secretEntries(resource.definition) : [];
    for (const entry of entries) {
      const secret = await input.secretReader.read(
        {
          actor: 'local-owner',
          purpose: 'mcp',
          scopeId: input.scopeId,
          roleRevision: input.roleRevision,
          resourceRef: {
            resourceId: resource.pin.resourceId!,
            revision: resource.pin.revision!
          }
        },
        entry.credentialId
      );
      if (secret.credentialId !== entry.credentialId) throw invalid('mcp_secret_identity');
      const slot = secretSlot({
        scopeId: input.scopeId,
        resourceId: resource.pin.resourceId!,
        revision: resource.pin.revision!,
        field: entry.field,
        credentialId: secret.credentialId,
        version: secret.version
      });
      sourceEnv[slot] = secret.value;
      values.push({ ...entry, slot, value: secret.value });
      facts.push({
        resourceId: resource.pin.resourceId!,
        revision: resource.pin.revision!,
        credentialId: secret.credentialId,
        version: secret.version,
        field: entry.field
      });
    }
    byResource.set(`${resource.pin.resourceId}@${resource.pin.revision}`, values);
  }
  return { byResource, facts, sourceEnv };
}

function frontmatterEdited(content: string, nativeName: string): string {
  const match = /^---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
  if (!match) throw invalid('skill_frontmatter');
  const document = parseDocument(match[2]!, {
    schema: 'core',
    uniqueKeys: true,
    merge: false
  });
  if (document.errors.length > 0 || document.warnings.length > 0 || document.contents === null) {
    throw invalid('skill_frontmatter');
  }
  document.set('name', nativeName);
  const frontmatter = String(document).replace(/\n+$/, '');
  return `---\n${frontmatter}\n---${match[3]}${content.slice(match[0].length)}`;
}

function makeReadOnly(tree: string): void {
  for (const entry of readdirSync(tree)) {
    const full = path.join(tree, entry);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      makeReadOnly(full);
      chmodSync(full, 0o500);
    } else {
      chmodSync(full, 0o400);
    }
  }
  chmodSync(tree, 0o500);
}

function verifyReadOnly(tree: string): void {
  const root = lstatSync(tree);
  if (!root.isDirectory() || (root.mode & 0o777) !== 0o500) {
    throw invalid('skill_delivery_permissions');
  }
  for (const entry of readdirSync(tree)) {
    const full = path.join(tree, entry);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      verifyReadOnly(full);
    } else if (!stat.isFile() || (stat.mode & 0o777) !== 0o400) {
      throw invalid('skill_delivery_permissions');
    }
  }
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function writeFileAtomic(file: string, bytes: Uint8Array): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, bytes, { mode: 0o600 });
  renameSync(temporary, file);
}

function plannedSkillFiles(resource: ValidatedSkillResource): {
  readonly files: readonly { path: string; encoding: 'utf8' | 'base64'; content: string }[];
  readonly deliveryDigest: string;
  readonly skillFile: string;
} {
  const files = resource.package.files.map((file) => {
    if (file.path === 'SKILL.md') {
      return {
        path: file.path,
        encoding: 'utf8' as const,
        content: frontmatterEdited(file.content, resource.nativeName)
      };
    }
    return { path: file.path, encoding: file.encoding, content: file.content };
  });
  const validated = validateSkillPackage({ format: 'workbench-skill-v1', files });
  return {
    files,
    deliveryDigest: validated.manifest.packageHash,
    skillFile: path.join(resource.nativeName, 'SKILL.md')
  };
}

function writeSkillDirectory(
  skillsRoot: string,
  metadataRoot: string,
  resource: ValidatedSkillResource
): {
  readonly expectation: SkillDeliveryExpectation;
} {
  const final = path.join(skillsRoot, resource.nativeName);
  const metadataPath = path.join(metadataRoot, `${resource.nativeName}.json`);
  const planned = plannedSkillFiles(resource);
  const expected = {
    schema: 'workbench.runtime-skill-delivery-v1',
    nativeName: resource.nativeName,
    resourceId: resource.pin.resourceId,
    revision: resource.pin.revision,
    sourceDigest: resource.pin.digest,
    deliveryDigest: planned.deliveryDigest,
    files: planned.files.map((file) => ({
      path: file.path,
      sha256: sha256(Buffer.from(file.content, file.encoding))
    }))
  };
  const existing = (): boolean => {
    if (!existsSync(final)) return false;
    const metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as {
      sourceDigest?: string;
      deliveryDigest?: string;
    };
    if (
      metadata.sourceDigest !== expected.sourceDigest ||
      metadata.deliveryDigest !== expected.deliveryDigest
    ) {
      throw invalid('skill_delivery_conflict');
    }
    for (const file of planned.files) {
      const actual = readFileSync(path.join(final, file.path));
      if (sha256(actual) !== sha256(Buffer.from(file.content, file.encoding))) {
        throw invalid('skill_delivery_corrupt');
      }
    }
    verifyReadOnly(final);
    return true;
  };
  if (!existing()) {
    const staging = path.join(skillsRoot, `.staging-${randomUUID()}`);
    try {
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const file of planned.files) {
        const target = path.join(staging, file.path);
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, Buffer.from(file.content, file.encoding), { mode: 0o600 });
      }
      writeFileAtomic(metadataPath, Buffer.from(`${JSON.stringify(expected, null, 2)}\n`));
      makeReadOnly(staging);
      try {
        renameSync(staging, final);
      } catch (error) {
        rmSync(staging, { recursive: true, force: true });
        if (!existing()) throw error;
      }
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }
  return {
    expectation: {
      resourceId: resource.pin.resourceId!,
      revision: resource.pin.revision!,
      nativeName: resource.nativeName,
      path: path.join(final, 'SKILL.md'),
      sourceDigest: resource.pin.digest!,
      deliveryDigest: planned.deliveryDigest
    }
  };
}

function descriptorFor(
  scopeId: string,
  resource: ValidatedMcpResource,
  workspaceDirectory: string,
  secrets: readonly McpSecretValue[]
): Record<string, unknown> {
  const definition = resource.definition.definition;
  if (definition.transport !== 'stdio') throw invalid('descriptor_transport');
  const literalEnv: Record<string, string> = Object.create(null) as Record<string, string>;
  const secretSlots: Record<string, string> = Object.create(null) as Record<string, string>;
  const secretByName = new Map(secrets.map((item) => [item.key, item]));
  for (const [key, value] of Object.entries(definition.environment ?? {})) {
    if (value.kind === 'literal') literalEnv[key] = value.value;
    else {
      const secret = secretByName.get(key);
      if (secret) secretSlots[key] = secret.slot;
      else {
        const slot = secretSlot({
          scopeId,
          resourceId: resource.pin.resourceId!,
          revision: resource.pin.revision!,
          field: `environment.${key}`,
          credentialId: value.credentialId,
          version: 0
        });
        secretSlots[key] = slot;
      }
    }
  }
  return {
    schema: 'workbench.runtime-mcp-descriptor-v1',
    command: [...definition.command],
    cwd: definition.cwd ?? workspaceDirectory,
    baseEnv: [...BASE_ENV],
    literalEnv,
    secretSlots
  };
}

function descriptorDigest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function writeResourceDelivery(input: {
  readonly runtimeRoot: string;
  readonly scopeId: string;
  readonly snapshotHash: string;
  readonly workspaceDirectory: string;
  readonly stateDir: string;
  readonly nodePath: string;
  readonly launcherPath: string;
  readonly skills: readonly ValidatedSkillResource[];
  readonly mcp: readonly ValidatedMcpResource[];
  readonly mcpSecrets: McpSecretRead;
}): ResourceDeliveryArtifacts {
  const resourcesRoot = path.join(
    input.runtimeRoot,
    'scopes',
    input.scopeId,
    input.snapshotHash,
    'resources'
  );
  const skillsRoot = path.join(resourcesRoot, 'skills');
  const skillMetadataRoot = path.join(resourcesRoot, 'skill-metadata');
  const mcpRoot = path.join(resourcesRoot, 'mcp');
  const mcpStateDir = path.join(input.stateDir, 'mcp');
  for (const dir of [resourcesRoot, skillMetadataRoot, mcpRoot, mcpStateDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const skillExpectations: SkillDeliveryExpectation[] = [];
  if (input.skills.length > 0) {
    mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
    for (const resource of input.skills) {
      skillExpectations.push(writeSkillDirectory(skillsRoot, skillMetadataRoot, resource).expectation);
    }
  }

  const configMcp: Record<string, unknown> = {};
  const allowMcp: string[] = [];
  const mcpExpectations: McpDeliveryExpectation[] = [];
  for (const resource of input.mcp) {
    const definition = resource.definition.definition;
    const key = `${resource.pin.resourceId}@${resource.pin.revision}`;
    const secrets = input.mcpSecrets.byResource.get(key) ?? [];
    mcpExpectations.push({
      resourceId: resource.pin.resourceId!,
      revision: resource.pin.revision!,
      nativeName: resource.nativeName,
      enabled: definition.enabled,
      transport: definition.transport
    });
    if (definition.enabled) allowMcp.push(resource.nativeName);
    if (process.platform === 'darwin' && definition.enabled && definition.transport === 'stdio') {
      const observer = checkMacosObserver();
      if (!observer.available) throw invalid('macos_process_observer_unavailable');
    }
    if (definition.transport === 'stdio') {
      const descriptor = descriptorFor(input.scopeId, resource, input.workspaceDirectory, secrets);
      const bytes = Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
      const descriptorPath = path.join(mcpRoot, `${resource.nativeName}.descriptor.json`);
      if (existsSync(descriptorPath)) {
        if (!readFileSync(descriptorPath).equals(bytes)) throw invalid('mcp_descriptor_conflict');
      } else {
        writeFileAtomic(descriptorPath, bytes);
      }
      configMcp[resource.nativeName] = {
        type: 'local',
        command: [
          input.nodePath,
          input.launcherPath,
          '--descriptor',
          descriptorPath,
          '--digest',
          descriptorDigest(bytes),
          '--size',
          String(bytes.length),
          '--state-dir',
          mcpStateDir,
          '--name',
          resource.nativeName
        ],
        cwd: input.workspaceDirectory,
        ...(definition.enabled ? {} : { disabled: true })
      };
    } else {
      const headers: Record<string, string> = Object.create(null) as Record<string, string>;
      const secretByName = new Map(secrets.map((item) => [item.key, item]));
      for (const [key, value] of Object.entries(definition.headers ?? {})) {
        if (value.kind === 'literal') headers[key] = value.value;
        else {
          const secret = secretByName.get(key);
          if (secret) {
            headers[key] = `{env:${secret.slot}}`;
          } else if (!definition.enabled) {
            headers[key] = `{env:${secretSlot({
              scopeId: input.scopeId,
              resourceId: resource.pin.resourceId!,
              revision: resource.pin.revision!,
              field: `headers.${key}`,
              credentialId: value.credentialId,
              version: 0
            })}}`;
          } else {
            throw invalid('mcp_http_secret');
          }
        }
      }
      configMcp[resource.nativeName] = {
        type: 'remote',
        url: definition.url,
        ...(Object.keys(headers).length === 0 ? {} : { headers }),
        oauth: false,
        ...(definition.enabled ? {} : { disabled: true })
      };
    }
  }

  const snapshotResources: RuntimePreparationResourceSnapshot['resources'] = [
    ...input.skills.map((resource) => ({
      resourceId: resource.pin.resourceId!,
      revision: resource.pin.revision!,
      kind: 'skill' as const,
      name: resource.pin.name,
      nativeName: resource.nativeName,
      sourceDigest: resource.pin.digest!,
      deliveryDigest: plannedSkillFiles(resource).deliveryDigest
    })),
    ...input.mcp.map((resource) => ({
      resourceId: resource.pin.resourceId!,
      revision: resource.pin.revision!,
      kind: 'mcp' as const,
      name: resource.pin.name,
      nativeName: resource.nativeName,
      sourceDigest: resource.pin.digest!,
      transport: resource.definition.definition.transport,
      enabled: resource.definition.definition.enabled
    }))
  ];
  return {
    ...(input.skills.length === 0
      ? {}
      : { configSkills: [skillsRoot] }),
    ...(input.mcp.length === 0 ? {} : { configMcp }),
    allowSkills: input.skills.map((resource) => resource.nativeName),
    allowMcp,
    sourceEnv: input.mcpSecrets.sourceEnv,
    skillExpectations,
    mcpExpectations,
    snapshotResources
  };
}

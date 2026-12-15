import { randomUUID } from 'node:crypto';

import type {
  ExecutionPermissionMode,
  McpDefinitionRead,
  McpPin,
  ModelSelection,
  RuntimeDescriptor,
  SkillPin,
  SkillPackageManifest,
  ThinkingSelection
} from '@sidera/runtime';
import {
  isExecutionPermissionMode,
  validateMcpDefinition,
  validateSkillPackage
} from '@sidera/runtime';

import {
  CatalogModuleError,
  MANAGED_MEMORY_PRESET,
  isManagedMemoryPreset,
  type CatalogService,
  type CredentialDraft,
  type CredentialReadContext,
  type CredentialRef,
  type CredentialSource,
  type CredentialSummary,
  type CredentialUsage,
  type LocalCredentialSource,
  type ManagedMemoryDraft,
  type ManagedMemoryPrepareDefinition,
  type McpPackageSummary,
  type ResourceAuthorizeContext,
  type ResourceAuthorizer,
  type ResourceManageContext,
  type ResourceOwnership,
  type ResourcePackageBody,
  type ResourcePackageInput,
  type ResourceReadContext,
  type ResolvedExecutionAssignment,
  type ResolveExecutionRequest,
  type ResourceDraft,
  type ResourceKind,
  type ResourceRef,
  type ResourceSummary,
  type RoleDraft,
  type RoleSummary,
  type RuntimeConfigDraft,
  type RuntimeConfigSummary,
  type SecretAuthorizer,
  type SecretReader,
  type SecretStore
} from './contracts.js';
import { withCredentialLock } from './credential-lock.js';
import { DenyAllResourceAuthorizer } from './resource-access.js';
import { ResourcePackageStore } from './resource-packages.js';
import {
  CatalogStore,
  type CatalogDatabase,
  type CredentialRecord,
  type ResourceRecord,
  type ResourceBodyFields,
  type RoleRecord,
  type RuntimeConfigRecord,
  type UpdateResult
} from './store.js';
import {
  hashJson,
  invalid,
  isRecord,
  readConfiguration,
  readModel,
  readObject,
  readOptionalString,
  readPositiveInt,
  readResourceRefs,
  readRuntimeDefaults,
  readSecret,
  readThinking,
  readUuid,
  readUuidList
} from './validation.js';

const ROLE_DRAFT_KEYS = [
  'name',
  'description',
  'instructions',
  'runtimeConfigId',
  'model',
  'thinking',
  'permissionMode',
  'avatar',
  'studioAuthority',
  'resources'
] as const;
const RUNTIME_CONFIG_DRAFT_KEYS = [
  'name',
  'description',
  'runtimeId',
  'model',
  'thinking',
  'authSource',
  'credentialIds',
  'nativeDefaults'
] as const;
const RESOURCE_DRAFT_KEYS = ['kind', 'name', 'description', 'ownership', 'configuration'] as const;
const CREDENTIAL_DRAFT_KEYS = ['alias', 'usage', 'providerId', 'source', 'secret'] as const;
const CREDENTIAL_PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

const RESOURCE_KINDS = new Set<ResourceKind>(['skill', 'mcp', 'integration', 'memory']);

function readPermissionMode(value: unknown, field: string): ExecutionPermissionMode {
  if (isExecutionPermissionMode(value)) return value;
  invalid(
    `'${field}' must be one of 'full-access', 'auto', 'accept-edits', 'plan', or 'inherit'.`,
    { field }
  );
}

function readAvatar(value: unknown): string {
  if (typeof value !== 'string') {
    invalid("'avatar' must be a string.", { field: 'avatar' });
  }
  const trimmed = value.trim();
  if (
    trimmed.length < 1 ||
    trimmed.length > 64 ||
    Buffer.byteLength(trimmed, 'utf8') > 128 ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /[<>"'`\\]/.test(trimmed) ||
    /^(?:javascript|data|vbscript|http|https|file):/i.test(trimmed)
  ) {
    invalid("'avatar' must be a safe 1-64 character label or emoji.", { field: 'avatar' });
  }
  return trimmed;
}

interface EffectiveRole {
  readonly runtimeConfig?: RuntimeConfigRecord;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly modelSource: string;
  readonly thinkingSource: string;
  readonly permissionModeSource?: string;
  readonly skills: readonly SkillPin[];
  readonly mcp: readonly McpPin[];
  readonly missing: readonly string[];
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function conflict(kind: string, id: string, expected: number, current: number): CatalogModuleError {
  return new CatalogModuleError(
    'revision_conflict',
    `${kind} '${id}' changed from revision ${expected} to ${current}; reload before saving.`,
    'revision_conflict',
    { kind, id, expectedRevision: expected, currentRevision: current }
  );
}

function notFoundWithCode(
  code: 'role_not_found' | 'runtime_config_not_found' | 'resource_not_found' | 'credential_not_found',
  kind: string,
  id: string
): CatalogModuleError {
  return new CatalogModuleError(code, `${kind} '${id}' was not found.`, 'not_found', { kind, id });
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') invalid(`'${field}' must be a boolean.`, { field });
  return value;
}

function sameOwnership(left: ResourceOwnership, right: ResourceOwnership): boolean {
  return (
    (left.kind === 'shared' && right.kind === 'shared') ||
    (left.kind === 'role' && right.kind === 'role' && left.roleId === right.roleId)
  );
}

export interface SqliteCatalogServiceOptions {
  readonly database: CatalogDatabase;
  readonly secretStore: SecretStore;
  /** Host-selected local source; omitted keeps the legacy macos_keychain default. */
  readonly localCredentialSource?: LocalCredentialSource;
  readonly authorizer: SecretAuthorizer;
  readonly resourceAuthorizer?: ResourceAuthorizer;
  readonly resourceRoot?: string;
  readonly runtimeDescriptions?: () => readonly RuntimeDescriptor[];
  readonly clock?: () => string;
  readonly idFactory?: () => string;
}

export class SqliteCatalogService implements CatalogService {
  readonly #database: CatalogDatabase;
  readonly #store: CatalogStore;
  readonly #secretStore: SecretStore;
  readonly #localCredentialSource: LocalCredentialSource;
  readonly #authorizer: SecretAuthorizer;
  readonly #resourceAuthorizer: ResourceAuthorizer;
  readonly #resourceStore?: ResourcePackageStore;
  readonly #runtimeDescriptions?: () => readonly RuntimeDescriptor[];
  readonly #idFactory: () => string;

  constructor(options: SqliteCatalogServiceOptions) {
    this.#database = options.database;
    this.#store = new CatalogStore(options.database, options.clock);
    this.#secretStore = options.secretStore;
    const localCredentialSource = options.localCredentialSource ?? 'macos_keychain';
    if (
      localCredentialSource !== 'macos_keychain' &&
      localCredentialSource !== 'linux_secret_service'
    ) {
      throw new CatalogModuleError(
        'invalid_request',
        "localCredentialSource must be 'macos_keychain' or 'linux_secret_service'.",
        'invalid_local_credential_source'
      );
    }
    this.#localCredentialSource = localCredentialSource;
    this.#authorizer = options.authorizer;
    this.#resourceAuthorizer = options.resourceAuthorizer ?? new DenyAllResourceAuthorizer();
    this.#resourceStore = options.resourceRoot === undefined ? undefined : new ResourcePackageStore(options.resourceRoot);
    this.#runtimeDescriptions = options.runtimeDescriptions;
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  // ---- roles ----

  async listRoles(options: { includeArchived?: boolean } = {}): Promise<readonly RoleSummary[]> {
    const includeArchived = optionalBoolean(options.includeArchived, 'includeArchived') ?? false;
    return this.#store.listRoles(includeArchived).map((role) => this.#roleSummary(role));
  }

  async getRole(reference: { roleId: string; revision?: number }): Promise<RoleSummary> {
    const roleId = readUuid(reference?.roleId, 'roleId');
    const revision = reference.revision === undefined
      ? undefined
      : readPositiveInt(reference.revision, 'revision');
    const role = this.#store.getRole(roleId, revision);
    if (!role) throw notFoundWithCode('role_not_found', 'Role', roleId);
    return this.#roleSummary(role);
  }

  async createRole(draft: RoleDraft): Promise<RoleSummary> {
    const roleId = this.#idFactory();
    const fields = this.#roleFields(draft, undefined, roleId);
    return this.#roleSummary(this.#store.createRole(roleId, fields));
  }

  async updateRole(
    roleId: string,
    expectedRevision: number,
    draft: RoleDraft
  ): Promise<RoleSummary> {
    const id = readUuid(roleId, 'roleId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const current = this.#store.getRole(id);
    if (!current) throw notFoundWithCode('role_not_found', 'Role', id);
    const merged = this.#roleFields(draft, current, id);
    const result = this.#store.updateRole(id, expected, merged);
    return this.#updatedRole(result, id, expected);
  }

  async archiveRole(roleId: string, expectedRevision: number): Promise<RoleSummary> {
    const id = readUuid(roleId, 'roleId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const result = this.#store.archiveRole(id, expected);
    return this.#updatedRole(result, id, expected);
  }

  async unarchiveRole(roleId: string, expectedRevision: number): Promise<RoleSummary> {
    const id = readUuid(roleId, 'roleId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const result = this.#store.unarchiveRole(id, expected);
    return this.#updatedRole(result, id, expected);
  }

  #updatedRole(result: UpdateResult<RoleRecord>, id: string, expected: number): RoleSummary {
    if (result.status === 'not_found') throw notFoundWithCode('role_not_found', 'Role', id);
    if (result.status === 'conflict') throw conflict('Role', id, expected, result.currentRevision);
    return this.#roleSummary(result.value);
  }

  #roleFields(draft: RoleDraft, current?: RoleRecord, roleId?: string): {
    name: string;
    description: string;
    instructions: string;
    runtimeConfigId?: string;
    model?: ModelSelection;
    thinking?: ThinkingSelection;
    permissionMode?: ExecutionPermissionMode;
    avatar?: string;
    studioAuthority: boolean;
    resources: readonly ResourceRef[];
  } {
    const record = readObject(draft, 'role', ROLE_DRAFT_KEYS);
    const name =
      readOptionalString(record, 'name', { maximum: 200, allowEmpty: true }) ??
      current?.name ??
      '';
    const description =
      readOptionalString(record, 'description', { maximum: 4_000, allowEmpty: true, multiline: true }) ??
      current?.description ??
      '';
    const instructions =
      readOptionalString(record, 'instructions', { maximum: 100_000, allowEmpty: true, multiline: true }) ??
      current?.instructions ??
      '';

    let runtimeConfigId = current?.runtimeConfigId;
    if (has(record, 'runtimeConfigId')) {
      if (record.runtimeConfigId === null) {
        runtimeConfigId = undefined;
      } else {
        runtimeConfigId = readUuid(record.runtimeConfigId, 'runtimeConfigId');
        const config = this.#store.getRuntimeConfig(runtimeConfigId);
        if (!config) {
          throw new CatalogModuleError(
            'invalid_request',
            `Runtime config '${runtimeConfigId}' does not exist.`,
            'runtime_config_missing',
            { runtimeConfigId }
          );
        }
      }
    }

    const model = has(record, 'model')
      ? record.model === null
        ? undefined
        : readModel(record.model, 'model')
      : current?.model;
    const thinking = has(record, 'thinking')
      ? record.thinking === null
        ? undefined
        : readThinking(record.thinking, 'thinking')
      : current?.thinking;
    const permissionMode = has(record, 'permissionMode')
      ? record.permissionMode === null
        ? undefined
        : readPermissionMode(record.permissionMode, 'permissionMode')
      : current?.permissionMode;
    const avatar = has(record, 'avatar')
      ? record.avatar === null
        ? undefined
        : readAvatar(record.avatar)
      : current?.avatar;
    const studioAuthority =
      optionalBoolean(record.studioAuthority, 'studioAuthority') ??
      current?.studioAuthority ??
      false;

    let resources = current?.resources ?? [];
    if (has(record, 'resources')) {
      resources = readResourceRefs(record.resources, 'resources');
      for (const ref of resources) {
        const resource = this.#store.getResource(ref.resourceId, ref.revision);
        if (!resource) {
          throw new CatalogModuleError(
            'invalid_request',
            `Resource '${ref.resourceId}' revision ${ref.revision} does not exist.`,
            'resource_missing',
            { resourceId: ref.resourceId, revision: ref.revision }
          );
        }
        if (
          resource.ownership.kind === 'role' &&
          (roleId === undefined || resource.ownership.roleId !== roleId)
        ) {
          throw new CatalogModuleError(
            'forbidden',
            `Resource '${ref.resourceId}' belongs to another role.`,
            'resource_ownership_denied',
            { resourceId: ref.resourceId, roleId: resource.ownership.roleId }
          );
        }
      }
    }

    return {
      name,
      description,
      instructions,
      ...(runtimeConfigId === undefined ? {} : { runtimeConfigId }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(avatar === undefined ? {} : { avatar }),
      studioAuthority,
      resources
    };
  }

  #roleSummary(role: RoleRecord): RoleSummary {
    const effective = this.#effectiveRole(role);
    return {
      roleId: role.roleId,
      name: role.name,
      description: role.description,
      instructions: role.instructions,
      revision: role.revision,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
      archived: role.archived,
      ...(role.runtimeConfigId === undefined ? {} : { runtimeConfigId: role.runtimeConfigId }),
      ...(role.model === undefined ? {} : { model: role.model }),
      ...(role.thinking === undefined ? {} : { thinking: role.thinking }),
      ...(role.permissionMode === undefined ? {} : { permissionMode: role.permissionMode }),
      ...(role.avatar === undefined ? {} : { avatar: role.avatar }),
      studioAuthority: role.studioAuthority,
      resources: role.resources,
      missing: effective.missing,
      runnable: effective.missing.length === 0
    };
  }

  #effectiveRole(
    role: RoleRecord,
    control?: {
      model?: ModelSelection;
      thinking?: ThinkingSelection;
      permissionMode?: ExecutionPermissionMode;
    },
    overrides?: {
      model?: ModelSelection;
      thinking?: ThinkingSelection;
      permissionMode?: ExecutionPermissionMode;
    }
  ): EffectiveRole {
    const missing: string[] = [];
    if (role.name.trim() === '') missing.push('name');

    const runtimeConfig =
      role.runtimeConfigId === undefined
        ? undefined
        : this.#store.getRuntimeConfig(role.runtimeConfigId);
    if (role.runtimeConfigId === undefined) {
      missing.push('runtime-config');
    } else if (!runtimeConfig) {
      missing.push('runtime-config-missing');
    }

    const nativeDefaults = runtimeConfig?.nativeDefaults;
    const modelChoice = this.#pick(
      control?.model,
      overrides?.model,
      role.model,
      runtimeConfig?.model,
      nativeDefaults?.model
    );
    const model = modelChoice.value;
    if (!model) missing.push('model');
    const thinkingChoice = this.#pick(
      control?.thinking,
      overrides?.thinking,
      role.thinking,
      runtimeConfig?.thinking,
      nativeDefaults?.thinking
    );
    const permissionModeChoice = this.#pick(
      control?.permissionMode,
      overrides?.permissionMode,
      role.permissionMode,
      undefined,
      undefined
    );

    if (runtimeConfig?.runtimeId === undefined) {
      if (runtimeConfig) missing.push('runtime');
    } else {
      missing.push(...this.#runtimeRegistrationMissing(runtimeConfig.runtimeId));
    }
    if (runtimeConfig) {
      missing.push(...this.#credentialReadinessMissing(runtimeConfig.credentialIds));
    }

    const skills: SkillPin[] = [];
    const mcp: McpPin[] = [];
    for (const reference of role.resources) {
      const resource = this.#store.getResource(reference.resourceId, reference.revision);
      if (!resource) {
        missing.push(`resource:${reference.resourceId}@${reference.revision}`);
        continue;
      }
      if (
        resource.ownership.kind === 'role' &&
        resource.ownership.roleId !== role.roleId
      ) {
        missing.push(`resource:${reference.resourceId}:ownership`);
        continue;
      }
      if (resource.archived) {
        missing.push(`resource:${reference.resourceId}:archived`);
        continue;
      }
      if (resource.name.trim() === '') missing.push(`resource:${reference.resourceId}:name`);
      if (resource.kind === undefined) {
        missing.push(`resource:${reference.resourceId}:kind`);
        continue;
      }
      if (resource.kind !== 'skill' && resource.kind !== 'mcp') continue;
      const view = this.#resourcePackageView(resource);
      if (view.missing.length > 0) {
        for (const item of view.missing) missing.push(`resource:${reference.resourceId}:${item}`);
        continue;
      }
      if (resource.kind === 'skill') {
        const manifest = view.package as SkillPackageManifest;
        skills.push({
          name: resource.name,
          resourceId: reference.resourceId,
          revision: reference.revision,
          digest: manifest.packageHash,
          packageHash: manifest.packageHash
        });
      } else {
        const definition = view.package as McpPackageSummary;
        mcp.push({
          name: resource.name,
          resourceId: reference.resourceId,
          revision: reference.revision,
          transport: definition.transport,
          configurationHash: definition.digest,
          digest: definition.digest,
          credentialIds: definition.credentialIds,
          enabled: definition.enabled
        });
      }
    }

    return {
      ...(runtimeConfig === undefined ? {} : { runtimeConfig }),
      ...(model === undefined ? {} : { model }),
      ...(thinkingChoice.value === undefined ? {} : { thinking: thinkingChoice.value }),
      ...(permissionModeChoice.value === undefined
        ? {}
        : {
            permissionMode: permissionModeChoice.value,
            permissionModeSource: permissionModeChoice.source
          }),
      modelSource: modelChoice.source,
      thinkingSource: thinkingChoice.source,
      skills,
      mcp,
      missing: unique(missing)
    };
  }

  #pick<T>(
    control: T | undefined,
    override: T | undefined,
    role: T | undefined,
    runtimeConfig: T | undefined,
    nativeDefault: T | undefined
  ): { readonly value?: T; readonly source: string } {
    if (control !== undefined) return { value: control, source: 'control' };
    if (override !== undefined) return { value: override, source: 'chat-override' };
    if (role !== undefined) return { value: role, source: 'role' };
    if (runtimeConfig !== undefined) return { value: runtimeConfig, source: 'runtime-config' };
    if (nativeDefault !== undefined) return { value: nativeDefault, source: 'native-default' };
    return { source: 'unresolved' };
  }

  #runtimeRegistrationMissing(runtimeId: string): readonly string[] {
    if (!this.#runtimeDescriptions) return ['runtime-unverified'];
    try {
      const descriptions = this.#runtimeDescriptions();
      if (descriptions.length === 0) return ['runtime-not-registered'];
      return descriptions.some((descriptor) => descriptor.runtimeId === runtimeId)
        ? []
        : ['runtime-not-registered'];
    } catch {
      return ['runtime-unverified'];
    }
  }

  #credentialReadinessMissing(credentialIds: readonly string[]): readonly string[] {
    const missing: string[] = [];
    for (const credentialId of credentialIds) {
      const credential = this.#store.getCredential(credentialId);
      if (!credential) {
        missing.push(`credential:${credentialId}:missing`);
      } else if (credential.status !== 'active') {
        missing.push(`credential:${credentialId}:${credential.status}`);
      } else if (credential.source === 'native_account') {
        missing.push(`credential:${credentialId}:source-unavailable`);
      } else if (credential.source !== this.#localCredentialSource) {
        missing.push(`credential:${credentialId}:source-mismatch`);
      } else if (credential.usage !== 'model-provider') {
        missing.push(`credential:${credentialId}:usage-mismatch`);
      }
    }
    return missing;
  }

  // ---- runtime configs ----

  async listRuntimeConfigs(options: { includeArchived?: boolean } = {}): Promise<readonly RuntimeConfigSummary[]> {
    const includeArchived = optionalBoolean(options.includeArchived, 'includeArchived') ?? false;
    return this.#store
      .listRuntimeConfigs(includeArchived)
      .map((config) => this.#runtimeConfigSummary(config));
  }

  async getRuntimeConfig(reference: {
    runtimeConfigId: string;
    revision?: number;
  }): Promise<RuntimeConfigSummary> {
    const id = readUuid(reference?.runtimeConfigId, 'runtimeConfigId');
    const revision = reference.revision === undefined
      ? undefined
      : readPositiveInt(reference.revision, 'revision');
    const config = this.#store.getRuntimeConfig(id, revision);
    if (!config) throw notFoundWithCode('runtime_config_not_found', 'Runtime config', id);
    return this.#runtimeConfigSummary(config);
  }

  async createRuntimeConfig(draft: RuntimeConfigDraft): Promise<RuntimeConfigSummary> {
    const fields = this.#runtimeConfigFields(draft);
    return this.#runtimeConfigSummary(
      this.#store.createRuntimeConfig(this.#idFactory(), fields)
    );
  }

  async updateRuntimeConfig(
    runtimeConfigId: string,
    expectedRevision: number,
    draft: RuntimeConfigDraft
  ): Promise<RuntimeConfigSummary> {
    const id = readUuid(runtimeConfigId, 'runtimeConfigId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const current = this.#store.getRuntimeConfig(id);
    if (!current) throw notFoundWithCode('runtime_config_not_found', 'Runtime config', id);
    const fields = this.#runtimeConfigFields(draft, current);
    const result = this.#store.updateRuntimeConfig(id, expected, fields);
    if (result.status === 'not_found') {
      throw notFoundWithCode('runtime_config_not_found', 'Runtime config', id);
    }
    if (result.status === 'conflict') {
      throw conflict('Runtime config', id, expected, result.currentRevision);
    }
    return this.#runtimeConfigSummary(result.value);
  }

  async archiveRuntimeConfig(
    runtimeConfigId: string,
    expectedRevision: number
  ): Promise<RuntimeConfigSummary> {
    const id = readUuid(runtimeConfigId, 'runtimeConfigId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const result = this.#store.archiveRuntimeConfig(id, expected);
    if (result.status === 'not_found') {
      throw notFoundWithCode('runtime_config_not_found', 'Runtime config', id);
    }
    if (result.status === 'conflict') {
      throw conflict('Runtime config', id, expected, result.currentRevision);
    }
    return this.#runtimeConfigSummary(result.value);
  }

  #runtimeConfigFields(
    draft: RuntimeConfigDraft,
    current?: RuntimeConfigRecord
  ): {
    name: string;
    description: string;
    runtimeId?: string;
    model?: ModelSelection;
    thinking?: ThinkingSelection;
    credentialIds: readonly string[];
    nativeDefaults?: { model?: ModelSelection; thinking?: ThinkingSelection };
  } {
    const record = readObject(draft, 'runtime config', RUNTIME_CONFIG_DRAFT_KEYS);
    const name =
      readOptionalString(record, 'name', { maximum: 200, allowEmpty: true }) ??
      current?.name ??
      '';
    const description =
      readOptionalString(record, 'description', { maximum: 4_000, allowEmpty: true, multiline: true }) ??
      current?.description ??
      '';

    let runtimeId = current?.runtimeId;
    if (has(record, 'runtimeId')) {
      runtimeId =
        record.runtimeId === null ? undefined : readUuid(record.runtimeId, 'runtimeId');
    }
    const model = has(record, 'model')
      ? record.model === null
        ? undefined
        : readModel(record.model, 'model')
      : current?.model;
    const thinking = has(record, 'thinking')
      ? record.thinking === null
        ? undefined
        : readThinking(record.thinking, 'thinking')
      : current?.thinking;

    let authSource = current?.authSource;
    if (has(record, 'authSource')) {
      if (record.authSource === null) {
        authSource = undefined;
      } else if (record.authSource === 'native_current' || record.authSource === 'workbench_credential') {
        authSource = record.authSource;
      } else {
        invalid("'authSource' must be native_current, workbench_credential or null.", {
          field: 'authSource'
        });
      }
    }

    let credentialIds = current?.credentialIds ?? [];
    if (has(record, 'credentialIds')) {
      credentialIds = readUuidList(record.credentialIds, 'credentialIds');
      for (const credentialId of credentialIds) {
        if (!this.#store.getCredential(credentialId)) {
          throw new CatalogModuleError(
            'invalid_request',
            `Credential '${credentialId}' does not exist.`,
            'credential_missing',
            { credentialId }
          );
        }
      }
    }
    if (authSource === 'native_current') {
      if (credentialIds.length > 0) {
        throw new CatalogModuleError(
          'invalid_request',
          'native_current cannot be combined with model credentialIds.',
          'auth_source_conflict',
          { authSource, credentialIds }
        );
      }
      credentialIds = [];
    }

    const nativeDefaults = has(record, 'nativeDefaults')
      ? record.nativeDefaults === null
        ? undefined
        : readRuntimeDefaults(record.nativeDefaults, 'nativeDefaults')
      : current?.nativeDefaults;

    return {
      name,
      description,
      ...(runtimeId === undefined ? {} : { runtimeId }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(authSource === undefined ? {} : { authSource }),
      credentialIds,
      ...(nativeDefaults === undefined ? {} : { nativeDefaults })
    };
  }

  #runtimeConfigSummary(config: RuntimeConfigRecord): RuntimeConfigSummary {
    const missing: string[] = [];
    if (config.name.trim() === '') missing.push('name');
    if (config.runtimeId === undefined) {
      missing.push('runtime');
    } else {
      missing.push(...this.#runtimeRegistrationMissing(config.runtimeId));
    }
    if ((config.model ?? config.nativeDefaults?.model) === undefined) missing.push('model');
    if (config.authSource !== 'native_current') {
      missing.push(...this.#credentialReadinessMissing(config.credentialIds));
    }
    return {
      runtimeConfigId: config.runtimeConfigId,
      name: config.name,
      description: config.description,
      ...(config.runtimeId === undefined ? {} : { runtimeId: config.runtimeId }),
      revision: config.revision,
      createdAt: config.createdAt,
      updatedAt: config.updatedAt,
      archived: config.archived,
      ...(config.model === undefined ? {} : { model: config.model }),
      ...(config.thinking === undefined ? {} : { thinking: config.thinking }),
      ...(config.authSource === undefined ? {} : { authSource: config.authSource }),
      credentialIds: config.credentialIds,
      ...(config.nativeDefaults === undefined ? {} : { nativeDefaults: config.nativeDefaults }),
      missing: unique(missing),
      runnable: missing.length === 0
    };
  }

  // ---- resources ----

  async listResources(options: { includeArchived?: boolean } = {}): Promise<readonly ResourceSummary[]> {
    const includeArchived = optionalBoolean(options.includeArchived, 'includeArchived') ?? false;
    return this.#store
      .listResources(includeArchived)
      .map((resource) => this.#resourceSummary(resource));
  }

  async getResource(reference: { resourceId: string; revision?: number }): Promise<ResourceSummary> {
    const id = readUuid(reference?.resourceId, 'resourceId');
    const revision = reference.revision === undefined
      ? undefined
      : readPositiveInt(reference.revision, 'revision');
    const resource = this.#store.getResource(id, revision);
    if (!resource) throw notFoundWithCode('resource_not_found', 'Resource', id);
    return this.#resourceSummary(resource);
  }

  async createResource(draft: ResourceDraft): Promise<ResourceSummary> {
    const fields = this.#resourceFields(draft);
    if (isManagedMemoryPreset(fields.configuration)) {
      throw new CatalogModuleError(
        'invalid_request',
        'The managed memory preset marker is reserved for the host-only publication path.',
        'managed_memory_preset_forbidden'
      );
    }
    return this.#resourceSummary(this.#store.createResource(this.#idFactory(), fields));
  }

  async createManagedMemory(
    draft: ManagedMemoryDraft,
    prepareDefinition: ManagedMemoryPrepareDefinition
  ): Promise<ResourceSummary> {
    if (typeof prepareDefinition !== 'function') invalid("'prepareDefinition' must be a function.");
    const record = readObject(draft, 'managedMemory', ['name', 'description', 'ownership']);
    const name = readOptionalString(record, 'name', { maximum: 200 });
    if (name === undefined || name.trim() === '') {
      invalid("'name' is required.", { field: 'name' });
    }
    const description =
      readOptionalString(record, 'description', { maximum: 4_000, allowEmpty: true, multiline: true }) ?? '';
    const ownership = this.#readOwnership(has(record, 'ownership') ? record.ownership : { kind: 'shared' });
    const store = this.#resourceStore;
    if (!store) {
      throw new CatalogModuleError(
        'resource_store_unavailable',
        'No resource package store is configured for this host.',
        'resource_store_unavailable'
      );
    }
    const resourceId = this.#idFactory();
    const preview: ResourceRecord = {
      resourceId,
      revision: 1,
      kind: 'mcp',
      name,
      description,
      ownership,
      configuration: { workbenchPreset: MANAGED_MEMORY_PRESET },
      createdAt: '',
      updatedAt: '',
      archived: false
    };
    // Authorization precedes any host callback that may create a private path.
    await this.#authorizeResource(
      preview,
      'manage',
      ownership.kind === 'role' ? ownership.roleId : undefined
    );
    const definition = await prepareDefinition(resourceId);
    let validated;
    try {
      validated = validateMcpDefinition(definition);
    } catch {
      throw new CatalogModuleError(
        'invalid_request',
        'The managed memory definition is invalid.',
        'managed_memory_definition_invalid',
        { resourceId }
      );
    }
    const body = store.saveMcpDefinition(validated);
    try {
      const created = this.#store.createResource(resourceId, {
        kind: 'mcp',
        name,
        description,
        ownership,
        configuration: { workbenchPreset: MANAGED_MEMORY_PRESET },
        body
      });
      return this.#resourceSummary(created);
    } catch (error) {
      store.discard(body);
      if (error instanceof CatalogModuleError) throw error;
      throw new CatalogModuleError(
        'catalog_unavailable',
        'Managed memory publication failed.',
        'managed_memory_publish_failed',
        { resourceId }
      );
    }
  }

  async updateResource(
    resourceId: string,
    expectedRevision: number,
    draft: ResourceDraft
  ): Promise<ResourceSummary> {
    const id = readUuid(resourceId, 'resourceId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const current = this.#store.getResource(id);
    if (!current) throw notFoundWithCode('resource_not_found', 'Resource', id);
    if (isManagedMemoryPreset(current.configuration)) {
      throw new CatalogModuleError(
        'forbidden',
        'Managed memory resources cannot be changed through the generic resource API.',
        'managed_memory_update_denied',
        { resourceId: id }
      );
    }
    const fields = this.#resourceFields(draft, current);
    if (isManagedMemoryPreset(fields.configuration)) {
      throw new CatalogModuleError(
        'invalid_request',
        'The managed memory preset marker is reserved for the host-only publication path.',
        'managed_memory_preset_forbidden'
      );
    }
    const result = this.#store.updateResource(id, expected, fields);
    if (result.status === 'not_found') throw notFoundWithCode('resource_not_found', 'Resource', id);
    if (result.status === 'conflict') throw conflict('Resource', id, expected, result.currentRevision);
    return this.#resourceSummary(result.value);
  }

  async archiveResource(resourceId: string, expectedRevision: number): Promise<ResourceSummary> {
    const id = readUuid(resourceId, 'resourceId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const result = this.#store.archiveResource(id, expected);
    if (result.status === 'not_found') throw notFoundWithCode('resource_not_found', 'Resource', id);
    if (result.status === 'conflict') throw conflict('Resource', id, expected, result.currentRevision);
    return this.#resourceSummary(result.value);
  }

  async saveResourcePackage(
    resourceId: string,
    expectedRevision: number,
    context: ResourceManageContext,
    data: ResourcePackageInput
  ): Promise<ResourceSummary> {
    const id = readUuid(resourceId, 'resourceId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const manage = this.#readManageContext(context);
    const current = this.#store.getResource(id);
    if (!current) throw notFoundWithCode('resource_not_found', 'Resource', id);
    if (current.kind !== 'skill' && current.kind !== 'mcp') {
      throw new CatalogModuleError(
        'resource_body_unsupported',
        'Only skill and MCP resources can have package bodies.',
        'resource_body_unsupported'
      );
    }
    if (isManagedMemoryPreset(current.configuration)) {
      throw new CatalogModuleError(
        'forbidden',
        'Managed memory package bodies are host-only.',
        'managed_memory_package_denied',
        { resourceId: id }
      );
    }
    if (
      current.ownership.kind === 'role' &&
      (manage.roleId === undefined || manage.roleId !== current.ownership.roleId)
    ) {
      throw new CatalogModuleError(
        'forbidden',
        'Role-owned resource access requires its owner role.',
        'resource_ownership_denied',
        { resourceId: id }
      );
    }
    await this.#authorizeResource(current, 'manage', manage.roleId);
    const store = this.#resourceStore;
    if (!store) {
      throw new CatalogModuleError(
        'resource_store_unavailable',
        'No resource package store is configured for this host.',
        'resource_store_unavailable'
      );
    }
    let body: ResourceBodyFields;
    try {
      if (current.kind === 'skill') {
        body = store.saveSkillPackage(validateSkillPackage(data));
      } else {
        body = store.saveMcpDefinition(validateMcpDefinition(data));
      }
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw new CatalogModuleError(
        'invalid_request',
        'The resource package is invalid.',
        'resource_package_invalid',
        { resourceId: id }
      );
    }
    try {
      const result = this.#store.updateResource(id, expected, {
        ...(current.kind === undefined ? {} : { kind: current.kind }),
        name: current.name,
        description: current.description,
        ownership: current.ownership,
        configuration: current.configuration,
        body
      });
      if (result.status === 'not_found') {
        store.discard(body);
        throw notFoundWithCode('resource_not_found', 'Resource', id);
      }
      if (result.status === 'conflict') {
        store.discard(body);
        throw conflict('Resource', id, expected, result.currentRevision);
      }
      return this.#resourceSummary(result.value);
    } catch (error) {
      if (!(error instanceof CatalogModuleError)) store.discard(body);
      throw error;
    }
  }

  async readResourcePackage(
    ref: ResourceRef,
    context: ResourceReadContext
  ): Promise<ResourcePackageBody> {
    const resourceId = readUuid(ref?.resourceId, 'resourceId');
    const revision = readPositiveInt(ref?.revision, 'revision');
    const resource = this.#store.getResource(resourceId, revision);
    if (!resource) throw notFoundWithCode('resource_not_found', 'Resource', resourceId);
    if (resource.kind !== 'skill' && resource.kind !== 'mcp') {
      throw new CatalogModuleError(
        'resource_body_unsupported',
        'Only skill and MCP resources have package bodies.',
        'resource_body_unsupported'
      );
    }
    if (isManagedMemoryPreset(resource.configuration) && context?.action !== 'execute') {
      throw new CatalogModuleError(
        'forbidden',
        'Managed memory package bodies are not exposed through the generic manage read.',
        'managed_memory_package_redacted',
        { resourceId }
      );
    }
    await this.#assertReadContext(resource, { resourceId, revision }, context);
    if (!this.#resourceStore) {
      throw new CatalogModuleError(
        'resource_store_unavailable',
        'No resource package store is configured for this host.',
        'resource_store_unavailable'
      );
    }
    if (!resource.body || resource.body.bodyKind !== resource.kind) {
      throw new CatalogModuleError(
        'resource_package_missing',
        'This resource revision has no trusted package body.',
        'resource_package_missing'
      );
    }
    return this.#resourceStore.read(resource.body);
  }

  #readManageContext(context: ResourceManageContext): ResourceManageContext {
    if (!isRecord(context)) invalid('resource manage context must be an object.');
    if (context.actor !== 'local-owner') invalid('resource manage actor must be local-owner.');
    if (context.action !== 'manage') invalid('resource manage action must be manage.');
    return {
      actor: 'local-owner',
      action: 'manage',
      ...(context.roleId === undefined ? {} : { roleId: readUuid(context.roleId, 'roleId') })
    };
  }

  async #assertReadContext(
    resource: ResourceRecord,
    ref: ResourceRef,
    context: ResourceReadContext
  ): Promise<void> {
    if (!isRecord(context)) invalid('resource read context must be an object.');
    if (context.actor !== 'local-owner') invalid('resource read actor must be local-owner.');
    if (context.action === 'manage') {
      const manageRoleId = context.roleId === undefined ? undefined : readUuid(context.roleId, 'roleId');
      if (resource.ownership.kind === 'role') {
        if (manageRoleId === undefined || manageRoleId !== resource.ownership.roleId) {
          throw new CatalogModuleError(
            'forbidden',
            'Role-owned resource access requires its owner role.',
            'resource_ownership_denied',
            { resourceId: ref.resourceId }
          );
        }
      }
      await this.#authorizeResource(resource, 'manage', manageRoleId);
      return;
    }
    if (context.action !== 'execute') invalid('resource read action must be manage or execute.');
    const roleId = readUuid(context.roleId, 'roleId');
    const scopeId = readUuid(context.scopeId, 'scopeId');
    const runtimeId = readUuid(context.runtimeId, 'runtimeId');
    const roleRevision = readPositiveInt(context.roleRevision, 'roleRevision');
    if (scopeId !== roleId) {
      throw new CatalogModuleError('forbidden', 'Execution scope does not match the role.', 'scope_mismatch');
    }
    const contextRef = isRecord(context.resourceRef)
      ? {
          resourceId: readUuid(context.resourceRef.resourceId, 'resourceRef.resourceId'),
          revision: readPositiveInt(context.resourceRef.revision, 'resourceRef.revision')
        }
      : undefined;
    if (
      contextRef === undefined ||
      contextRef.resourceId !== ref.resourceId ||
      contextRef.revision !== ref.revision
    ) {
      throw new CatalogModuleError('forbidden', 'Resource reference does not match.', 'resource_ref_mismatch');
    }
    const role = this.#store.getRole(roleId, roleRevision);
    if (!role) {
      throw new CatalogModuleError('forbidden', 'Captured role revision is unavailable.', 'role_revision_missing');
    }
    if (!role.resources.some((item) => item.resourceId === ref.resourceId && item.revision === ref.revision)) {
      throw new CatalogModuleError('forbidden', 'Resource is not bound at the captured role revision.', 'resource_not_bound');
    }
    if (resource.ownership.kind === 'role' && resource.ownership.roleId !== roleId) {
      throw new CatalogModuleError('forbidden', 'Resource belongs to another role.', 'resource_ownership_denied');
    }
    await this.#authorizeResource(resource, 'execute', roleId, {
      runtimeId,
      scopeId,
      roleRevision
    });
  }

  async #authorizeResource(
    resource: ResourceRecord,
    action: 'manage' | 'execute',
    roleId?: string,
    execution?: { runtimeId: string; scopeId: string; roleRevision: number }
  ): Promise<void> {
    if (resource.kind === undefined) {
      throw new CatalogModuleError('resource_body_unsupported', 'Resource kind is unavailable.', 'resource_kind_missing');
    }
    const context: ResourceAuthorizeContext = {
      actor: 'local-owner',
      action,
      resourceId: resource.resourceId,
      revision: resource.revision,
      kind: resource.kind,
      ownership: resource.ownership,
      ...(roleId === undefined ? {} : { roleId }),
      ...(execution === undefined
        ? {}
        : {
            runtimeId: execution.runtimeId,
            scopeId: execution.scopeId,
            roleRevision: execution.roleRevision
          })
    };
    await this.#resourceAuthorizer.authorize(context);
  }

  #resourceFields(
    draft: ResourceDraft,
    current?: ResourceRecord
  ): {
    kind?: ResourceKind;
    name: string;
    description: string;
    ownership: ResourceOwnership;
    configuration: Readonly<Record<string, unknown>>;
    body?: ResourceBodyFields;
  } {
    const record = readObject(draft, 'resource', RESOURCE_DRAFT_KEYS);
    let kind = current?.kind;
    if (has(record, 'kind')) {
      if (record.kind !== undefined) {
        if (typeof record.kind !== 'string' || !RESOURCE_KINDS.has(record.kind as ResourceKind)) {
          invalid("'kind' must be one of skill, mcp, integration or memory.", { field: 'kind' });
        }
        kind = record.kind as ResourceKind;
      } else {
        kind = undefined;
      }
    }
    const name =
      readOptionalString(record, 'name', { maximum: 200, allowEmpty: true }) ??
      current?.name ??
      '';
    const description =
      readOptionalString(record, 'description', { maximum: 4_000, allowEmpty: true, multiline: true }) ??
      current?.description ??
      '';
    const configuration = has(record, 'configuration')
      ? readConfiguration(record.configuration, 'configuration')
      : current?.configuration ?? {};
    const ownership = has(record, 'ownership')
      ? this.#readOwnership(record.ownership)
      : current?.ownership ?? { kind: 'shared' };
    if (current && !sameOwnership(current.ownership, ownership)) {
      invalid('ownership is immutable after resource creation.', { field: 'ownership' });
    }
    return {
      ...(kind === undefined ? {} : { kind }),
      name,
      description,
      ownership,
      configuration,
      ...(current?.body === undefined ? {} : { body: current.body })
    };
  }

  #readOwnership(value: unknown): ResourceOwnership {
    if (!isRecord(value)) invalid("'ownership' must be an object.", { field: 'ownership' });
    if (value.kind === 'shared') {
      for (const key of Object.keys(value)) {
        if (key !== 'kind') invalid("'ownership' contains unknown field.", { field: 'ownership' });
      }
      return { kind: 'shared' };
    }
    if (value.kind === 'role') {
      for (const key of Object.keys(value)) {
        if (key !== 'kind' && key !== 'roleId') {
          invalid("'ownership' contains unknown field.", { field: 'ownership' });
        }
      }
      const roleId = readUuid(value.roleId, 'ownership.roleId');
      if (!this.#store.getRole(roleId)) {
        throw new CatalogModuleError(
          'invalid_request',
          `Role '${roleId}' does not exist.`,
          'role_missing',
          { roleId }
        );
      }
      return { kind: 'role', roleId };
    }
    invalid("'ownership.kind' must be 'shared' or 'role'.", { field: 'ownership' });
  }

  #resourcePackageView(resource: ResourceRecord): {
    package?: SkillPackageManifest | McpPackageSummary;
    missing: string[];
  } {
    if (resource.kind !== 'skill' && resource.kind !== 'mcp') return { missing: [] };
    if (!resource.body || resource.body.bodyKind !== resource.kind) {
      return { missing: ['body'] };
    }
    try {
      if (resource.kind === 'skill') {
        const parsed = JSON.parse(resource.body.bodyJson) as unknown;
        if (
          !isRecord(parsed) ||
          parsed.format !== 'sidera-skill-v1' ||
          parsed.root !== 'SKILL.md' ||
          !Array.isArray(parsed.files) ||
          typeof parsed.packageHash !== 'string' ||
          parsed.packageHash !== resource.body.bodyDigest
        ) {
          return { missing: ['body'] };
        }
        return { package: parsed as unknown as SkillPackageManifest, missing: [] };
      }
      const parsed = JSON.parse(resource.body.bodyJson) as unknown;
      const validated = validateMcpDefinition(parsed);
      if (validated.digest !== resource.body.bodyDigest) return { missing: ['body'] };
      return {
        package: {
          format: 'sidera-mcp-v1',
          transport: validated.definition.transport,
          enabled: validated.definition.enabled,
          digest: validated.digest,
          credentialIds: validated.credentialIds
        },
        missing: []
      };
    } catch {
      return { missing: ['body'] };
    }
  }

  #resourceSummary(resource: ResourceRecord): ResourceSummary {
    const missing: string[] = [];
    if (resource.name.trim() === '') missing.push('name');
    if (resource.kind === undefined) missing.push('kind');
    const view =
      resource.kind === 'skill' || resource.kind === 'mcp'
        ? this.#resourcePackageView(resource)
        : { missing: [] as string[] };
    missing.push(...view.missing);
    return {
      resourceId: resource.resourceId,
      ...(resource.kind === undefined ? {} : { kind: resource.kind }),
      name: resource.name,
      description: resource.description,
      revision: resource.revision,
      createdAt: resource.createdAt,
      updatedAt: resource.updatedAt,
      archived: resource.archived,
      ownership: resource.ownership,
      configuration: resource.configuration,
      ...(view.package === undefined ? {} : { package: view.package }),
      missing: unique(missing),
      runnable: missing.length === 0
    };
  }

  // ---- resolution ----

  async resolveExecution(request: ResolveExecutionRequest): Promise<ResolvedExecutionAssignment> {
    if (!isRecord(request)) invalid('resolve request must be an object.');
    for (const key of Object.keys(request)) {
      if (
        key !== 'roleRef' &&
        key !== 'control' &&
        key !== 'overrides' &&
        key !== 'requireCurrentRoleRevision'
      ) {
        invalid(`resolve request contains unknown field '${key}'.`, { field: key });
      }
    }
    if (!isRecord(request.roleRef)) invalid("'roleRef' is required.");
    for (const key of Object.keys(request.roleRef)) {
      if (key !== 'roleId' && key !== 'revision') {
        invalid(`'roleRef' contains unknown field '${key}'.`, { field: key });
      }
    }
    if (
      request.requireCurrentRoleRevision !== undefined &&
      request.requireCurrentRoleRevision !== true
    ) {
      invalid("'requireCurrentRoleRevision' must be true when present.", {
        field: 'requireCurrentRoleRevision'
      });
    }
    const roleId = readUuid(request.roleRef.roleId, 'roleRef.roleId');
    const revision = readPositiveInt(request.roleRef.revision, 'roleRef.revision');
    const requireCurrentRoleRevision = request.requireCurrentRoleRevision === true;
    const role = requireCurrentRoleRevision
      ? (() => {
          const head = this.#store.getRole(roleId);
          if (!head) throw notFoundWithCode('role_not_found', 'Role', roleId);
          if (head.revision !== revision) {
            throw conflict('Role', roleId, revision, head.revision);
          }
          if (head.archived) {
            throw new CatalogModuleError(
              'role_not_found',
              `Role '${roleId}' is archived.`,
              'role_archived',
              { roleId, revision }
            );
          }
          return head;
        })()
      : this.#store.getRole(roleId, revision);
    if (!role) throw notFoundWithCode('role_not_found', 'Role', roleId);

    const control = request.control === undefined ? undefined : this.#readSelection(request.control, 'control');
    const overrides =
      request.overrides === undefined ? undefined : this.#readSelection(request.overrides, 'overrides');
    const effective = this.#effectiveRole(role, control, overrides);
    const settings = {
      roleRevision: role.revision,
      ...(effective.runtimeConfig === undefined
        ? {}
        : { runtimeConfigRevision: effective.runtimeConfig.revision }),
      scopeId: roleId,
      ...(effective.model === undefined ? {} : { model: effective.model }),
      ...(effective.thinking === undefined ? {} : { thinking: effective.thinking }),
      ...(effective.permissionMode === undefined
        ? {}
        : { permissionMode: effective.permissionMode }),
      instructions: role.instructions.trim() === '' ? [] : [role.instructions],
      skills: effective.skills,
      mcp: effective.mcp,
      ...(effective.runtimeConfig?.authSource === undefined
        ? {}
        : { authSource: effective.runtimeConfig.authSource }),
      ...(effective.runtimeConfig === undefined ||
      effective.runtimeConfig.authSource === 'native_current'
        ? {}
        : { credentialIds: effective.runtimeConfig.credentialIds })
    };
    const runtimeConfig = effective.runtimeConfig;
    const configHash = hashJson({
      role: { roleId, revision: role.revision },
      runtimeConfig:
        runtimeConfig === undefined
          ? null
          : { runtimeConfigId: runtimeConfig.runtimeConfigId, revision: runtimeConfig.revision },
      settings,
      fieldSources: {
        model: effective.modelSource,
        thinking: effective.thinkingSource,
        ...(effective.permissionModeSource === undefined
          ? {}
          : { permissionMode: effective.permissionModeSource })
      }
    });

    return {
      role: { roleId, revision },
      ...(runtimeConfig === undefined
        ? {}
        : {
            runtimeConfig: {
              runtimeConfigId: runtimeConfig.runtimeConfigId,
              revision: runtimeConfig.revision
            },
            ...(runtimeConfig.runtimeId === undefined
              ? {}
              : { runtimeId: runtimeConfig.runtimeId })
          }),
      scopeId: roleId,
      settings,
      configHash,
      fieldSources: {
        model: effective.modelSource,
        thinking: effective.thinkingSource,
        ...(effective.permissionModeSource === undefined
          ? {}
          : { permissionMode: effective.permissionModeSource }),
        instructions: 'role',
        skills: 'role',
        mcp: 'role'
      },
      runnable: effective.missing.length === 0,
      missing: effective.missing
    };
  }

  #readSelection(
    value: unknown,
    field: string
  ): {
    model?: ModelSelection;
    thinking?: ThinkingSelection;
    permissionMode?: ExecutionPermissionMode;
  } {
    if (!isRecord(value)) invalid(`'${field}' must be an object.`, { field });
    for (const key of Object.keys(value)) {
      if (key !== 'model' && key !== 'thinking' && key !== 'permissionMode') {
        invalid(`'${field}' contains unknown field '${key}'.`, { field });
      }
    }
    return {
      ...(value.model === undefined ? {} : { model: readModel(value.model, `${field}.model`) }),
      ...(value.thinking === undefined
        ? {}
        : { thinking: readThinking(value.thinking, `${field}.thinking`) }),
      ...(value.permissionMode === undefined
        ? {}
        : { permissionMode: readPermissionMode(value.permissionMode, `${field}.permissionMode`) })
    };
  }

  // ---- credentials ----

  async listCredentials(options: { includeRevoked?: boolean } = {}): Promise<readonly CredentialSummary[]> {
    const includeRevoked = optionalBoolean(options.includeRevoked, 'includeRevoked') ?? false;
    return this.#store
      .listCredentials(includeRevoked)
      .map((credential) => this.#credentialSummary(credential));
  }

  async getCredential(credentialId: string): Promise<CredentialSummary> {
    const id = readUuid(credentialId, 'credentialId');
    const credential = this.#store.getCredential(id);
    if (!credential) throw notFoundWithCode('credential_not_found', 'Credential', id);
    return this.#credentialSummary(credential);
  }

  async createCredential(draft: CredentialDraft): Promise<CredentialSummary> {
    const record = readObject(draft, 'credential', CREDENTIAL_DRAFT_KEYS);
    const alias = readOptionalString(record, 'alias', { maximum: 200 });
    if (alias === undefined) invalid("'alias' is required.", { field: 'alias' });
    const requestedSource = record.source;
    if (
      requestedSource !== undefined &&
      requestedSource !== 'macos_keychain' &&
      requestedSource !== 'linux_secret_service' &&
      requestedSource !== 'native_account'
    ) {
      invalid(
        "'source' must be macos_keychain, linux_secret_service or native_account.",
        { field: 'source' }
      );
    }
    if (requestedSource === 'native_account') {
      throw new CatalogModuleError(
        'credential_source_unavailable',
        'Reusing a native account is not connected yet. Create a local credential reference instead.',
        'native_account_unavailable'
      );
    }
    const source = requestedSource ?? this.#localCredentialSource;
    if (source !== this.#localCredentialSource) {
      throw new CatalogModuleError(
        'credential_source_unavailable',
        `Credential source '${source}' is not available on this host.`,
        'credential_source_mismatch',
        { source, localSource: this.#localCredentialSource }
      );
    }
    const usage = this.#readUsage(record.usage);
    const providerId = this.#readProviderId(record.providerId, usage);
    const secret = record.secret === undefined ? undefined : readSecret(record.secret, 'secret');
    const credentialId = this.#idFactory();
    const ref: CredentialRef = { credentialId };

    return withCredentialLock(this.#database, credentialId, async () => {
      // The generated reference is persisted before any vault write so a failed
      // or uncertain write remains discoverable as pending/failed.
      const pending = this.#store.createCredential(credentialId, {
        alias,
        usage,
        ...(providerId === undefined ? {} : { providerId }),
        source,
        status: 'pending'
      });
      if (secret === undefined) return this.#credentialSummary(pending);

      try {
        await this.#secretStore.putNew(ref, secret);
      } catch (error) {
        const version = this.#persistCredentialFailure(pending, this.#errorCode(error));
        throw this.#credentialVaultError(error, credentialId, version);
      }

      const result = this.#applyCredentialState(
        credentialId,
        pending.version,
        {
          alias,
          usage,
          ...(providerId === undefined ? {} : { providerId }),
          source,
          status: 'active'
        },
        pending.version,
        true
      );
      return this.#credentialSummary(result);
    });
  }

  async setCredentialSecret(
    credentialId: string,
    expectedVersion: number,
    secretValue: string
  ): Promise<CredentialSummary> {
    const id = readUuid(credentialId, 'credentialId');
    const expected = readPositiveInt(expectedVersion, 'expectedVersion');
    const secret = readSecret(secretValue, 'secret');
    const ref: CredentialRef = { credentialId: id };

    return withCredentialLock(this.#database, id, async () => {
      const current = this.#store.getCredential(id);
      if (!current) throw notFoundWithCode('credential_not_found', 'Credential', id);
      if (current.version !== expected) {
        throw conflict('Credential', id, expected, current.version);
      }
      this.#assertCredentialSource(current.source, id);

      const pendingResult = this.#store.updateCredential(id, expected, {
        alias: current.alias,
        usage: current.usage,
        ...(current.providerId === undefined ? {} : { providerId: current.providerId }),
        source: current.source,
        status: 'pending',
        ...(current.replacesId === undefined ? {} : { replacesId: current.replacesId })
      });
      if (pendingResult.status === 'conflict') {
        throw conflict('Credential', id, expected, pendingResult.currentRevision);
      }
      if (pendingResult.status === 'not_found') {
        throw notFoundWithCode('credential_not_found', 'Credential', id);
      }
      const pending = pendingResult.value;

      try {
        await this.#secretStore.replaceOwned(ref, secret);
      } catch (error) {
        const version = this.#persistCredentialFailure(pending, this.#errorCode(error));
        throw this.#credentialVaultError(error, id, version);
      }

      const result = this.#applyCredentialState(
        id,
        pending.version,
        {
          alias: current.alias,
          usage: current.usage,
          ...(current.providerId === undefined ? {} : { providerId: current.providerId }),
          source: current.source,
          status: 'active',
          ...(current.replacesId === undefined ? {} : { replacesId: current.replacesId })
        },
        pending.version,
        true
      );
      return this.#credentialSummary(result);
    });
  }

  async revokeCredential(credentialId: string, expectedVersion: number): Promise<CredentialSummary> {
    const id = readUuid(credentialId, 'credentialId');
    const expected = readPositiveInt(expectedVersion, 'expectedVersion');
    const ref: CredentialRef = { credentialId: id };

    return withCredentialLock(this.#database, id, async () => {
      const current = this.#store.getCredential(id);
      if (!current) throw notFoundWithCode('credential_not_found', 'Credential', id);
      if (current.version !== expected) {
        throw conflict('Credential', id, expected, current.version);
      }
      this.#assertCredentialSource(current.source, id);

      const pendingResult = this.#store.updateCredential(id, expected, {
        alias: current.alias,
        usage: current.usage,
        ...(current.providerId === undefined ? {} : { providerId: current.providerId }),
        source: current.source,
        status: 'pending',
        ...(current.replacesId === undefined ? {} : { replacesId: current.replacesId })
      });
      if (pendingResult.status === 'conflict') {
        throw conflict('Credential', id, expected, pendingResult.currentRevision);
      }
      if (pendingResult.status === 'not_found') {
        throw notFoundWithCode('credential_not_found', 'Credential', id);
      }
      const pending = pendingResult.value;

      try {
        await this.#secretStore.deleteOwned(ref);
      } catch (error) {
        const version = this.#persistCredentialFailure(pending, this.#errorCode(error));
        throw this.#credentialVaultError(error, id, version);
      }

      const result = this.#applyCredentialState(
        id,
        pending.version,
        {
          alias: current.alias,
          usage: current.usage,
          ...(current.providerId === undefined ? {} : { providerId: current.providerId }),
          source: current.source,
          status: 'revoked',
          ...(current.replacesId === undefined ? {} : { replacesId: current.replacesId })
        },
        pending.version,
        true
      );
      return this.#credentialSummary(result);
    });
  }

  #assertCredentialSource(source: CredentialSource, credentialId: string): void {
    if (source === 'native_account') {
      throw new CatalogModuleError(
        'credential_source_unavailable',
        'Reusing a native account is not connected yet.',
        'native_account_unavailable',
        { credentialId }
      );
    }
    if (source !== this.#localCredentialSource) {
      throw new CatalogModuleError(
        'credential_source_unavailable',
        `Credential source '${source}' is not available on this host.`,
        'credential_source_mismatch',
        { credentialId, source, localSource: this.#localCredentialSource }
      );
    }
  }

  #errorCode(error: unknown): string {
    return error instanceof CatalogModuleError ? error.code : 'credential_store_unavailable';
  }

  #applyCredentialState(
    credentialId: string,
    expectedVersion: number,
    fields: {
      alias: string;
      usage?: CredentialUsage;
      providerId?: string;
      source: CredentialRecord['source'];
      status: CredentialRecord['status'];
      replacesId?: string;
      failureCode?: string;
    },
    pendingVersion: number,
    vaultChanged: boolean
  ): CredentialRecord {
    try {
      const result = this.#store.updateCredential(credentialId, expectedVersion, fields);
      if (result.status === 'updated') return result.value;
      throw this.#credentialMetadataError(credentialId, pendingVersion, vaultChanged);
    } catch (error) {
      if (error instanceof CatalogModuleError) throw error;
      throw this.#credentialMetadataError(credentialId, pendingVersion, vaultChanged);
    }
  }

  #persistCredentialFailure(current: CredentialRecord, failureCode: string): number {
    try {
      const result = this.#store.updateCredential(current.credentialId, current.version, {
        alias: current.alias,
        usage: current.usage,
        ...(current.providerId === undefined ? {} : { providerId: current.providerId }),
        source: current.source,
        status: 'failed',
        failureCode,
        ...(current.replacesId === undefined ? {} : { replacesId: current.replacesId })
      });
      return result.status === 'updated' ? result.value.version : current.version;
    } catch {
      return current.version;
    }
  }

  #credentialVaultError(error: unknown, credentialId: string, version: number): CatalogModuleError {
    const code = this.#errorCode(error);
    return new CatalogModuleError(
      code as CatalogModuleError['code'],
      error instanceof CatalogModuleError
        ? error.message
        : 'The credential store operation failed. Check the credential status before retrying.',
      error instanceof CatalogModuleError ? error.reasonCode : 'credential_vault_failure',
      { credentialId, version, failureCode: code }
    );
  }

  #credentialMetadataError(
    credentialId: string,
    version: number,
    vaultChanged: boolean
  ): CatalogModuleError {
    return new CatalogModuleError(
      'credential_write_unknown',
      vaultChanged
        ? 'The credential material may have changed but the final metadata revision was not persisted. The pending reference is not usable; check it before retrying.'
        : 'The credential metadata could not be updated before the vault operation; the previous state remains.',
      'credential_metadata_not_persisted',
      { credentialId, version, metadataPersisted: true, vaultChanged }
    );
  }

  #readUsage(value: unknown): CredentialUsage {
    if (value === undefined) return 'model-provider';
    if (value === 'model-provider' || value === 'mcp') return value;
    invalid("'usage' must be 'model-provider' or 'mcp'.", { field: 'usage' });
  }

  #readProviderId(value: unknown, usage: CredentialUsage): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new CatalogModuleError(
        'invalid_request',
        "'providerId' must be a lowercase identifier (1-120 chars matching /^[a-z0-9][a-z0-9._-]*$/).",
        'invalid_provider_id',
        { field: 'providerId' }
      );
    }
    const trimmed = value.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > 120 ||
      !CREDENTIAL_PROVIDER_ID_PATTERN.test(trimmed)
    ) {
      throw new CatalogModuleError(
        'invalid_request',
        "'providerId' must be 1-120 characters matching /^[a-z0-9][a-z0-9._-]*$/.",
        'invalid_provider_id',
        { field: 'providerId' }
      );
    }
    if (usage === 'mcp') {
      throw new CatalogModuleError(
        'invalid_request',
        "'providerId' is only supported for 'model-provider' credentials.",
        'invalid_provider_id',
        { field: 'providerId', usage }
      );
    }
    return trimmed;
  }

  async #assertMcpCredentialBinding(
    context: CredentialReadContext,
    credentialId: string
  ): Promise<void> {
    if (
      context.scopeId === undefined ||
      context.roleRevision === undefined ||
      context.resourceRef === undefined
    ) {
      throw new CatalogModuleError(
        'forbidden',
        'MCP credential reads require the captured role revision and resource reference.',
        'mcp_binding_missing'
      );
    }
    const roleId = readUuid(context.scopeId, 'scopeId');
    const roleRevision = readPositiveInt(context.roleRevision, 'roleRevision');
    const resourceRef = {
      resourceId: readUuid(context.resourceRef.resourceId, 'resourceRef.resourceId'),
      revision: readPositiveInt(context.resourceRef.revision, 'resourceRef.revision')
    };
    const role = this.#store.getRole(roleId, roleRevision);
    if (!role) {
      throw new CatalogModuleError('forbidden', 'Captured role revision is unavailable.', 'role_revision_missing');
    }
    if (
      !role.resources.some(
        (item) => item.resourceId === resourceRef.resourceId && item.revision === resourceRef.revision
      )
    ) {
      throw new CatalogModuleError('forbidden', 'Resource is not bound at the captured role revision.', 'resource_not_bound');
    }
    const resource = this.#store.getResource(resourceRef.resourceId, resourceRef.revision);
    if (!resource || resource.kind !== 'mcp') {
      throw new CatalogModuleError('forbidden', 'MCP resource is unavailable.', 'mcp_resource_unavailable');
    }
    if (resource.ownership.kind === 'role' && resource.ownership.roleId !== roleId) {
      throw new CatalogModuleError('forbidden', 'MCP resource belongs to another role.', 'resource_ownership_denied');
    }
    const view = this.#resourcePackageView(resource);
    if (view.missing.length > 0) {
      throw new CatalogModuleError('forbidden', 'MCP definition is not available.', 'mcp_definition_missing');
    }
    const definition = view.package as McpPackageSummary;
    if (!definition.enabled) {
      throw new CatalogModuleError('forbidden', 'MCP definition is disabled.', 'mcp_disabled');
    }
    if (!definition.credentialIds.includes(credentialId)) {
      throw new CatalogModuleError('forbidden', 'MCP definition does not reference this credential.', 'mcp_secret_not_bound');
    }
  }

  #credentialSummary(credential: CredentialRecord): CredentialSummary {
    return {
      credentialId: credential.credentialId,
      alias: credential.alias,
      usage: credential.usage,
      ...(credential.providerId === undefined ? {} : { providerId: credential.providerId }),
      source: credential.source,
      status: credential.status,
      version: credential.version,
      createdAt: credential.createdAt,
      updatedAt: credential.updatedAt,
      ...(credential.replacesId === undefined ? {} : { replacesId: credential.replacesId }),
      ...(credential.failureCode === undefined ? {} : { failureCode: credential.failureCode })
    };
  }

  async readSecret(context: CredentialReadContext, ref: CredentialRef): Promise<string> {
    return (await this.readSecretWithVersion(context, ref)).value;
  }

  async readSecretWithVersion(
    context: CredentialReadContext,
    ref: CredentialRef
  ): Promise<{ credentialId: string; version: number; value: string }> {
    const credentialId = readUuid(ref?.credentialId, 'credentialId');
    await this.#authorizer.authorize(context, { credentialId });
    return withCredentialLock(this.#database, credentialId, async () => {
      const credential = this.#store.getCredential(credentialId);
      if (!credential) throw notFoundWithCode('credential_not_found', 'Credential', credentialId);
      const expectedUsage: CredentialUsage =
        context.purpose === 'mcp' || context.purpose === 'mcp-probe'
          ? 'mcp'
          : 'model-provider';
      if (credential.usage !== expectedUsage) {
        throw new CatalogModuleError(
          'credential_usage_mismatch',
          'The credential usage does not match this read purpose.',
          'credential_usage_mismatch',
          { credentialId, usage: credential.usage, purpose: context.purpose }
        );
      }
      if (context.purpose === 'mcp') {
        await this.#assertMcpCredentialBinding(context, credentialId);
      } else if (context.purpose === 'mcp-probe' && context.resourceRef !== undefined) {
        const resourceId = readUuid(context.resourceRef.resourceId, 'resourceRef.resourceId');
        const revision = readPositiveInt(context.resourceRef.revision, 'resourceRef.revision');
        const resource = this.#store.getResource(resourceId, revision);
        const view =
          resource !== undefined && resource.kind === 'mcp'
            ? this.#resourcePackageView(resource)
            : undefined;
        if (
          resource === undefined ||
          resource.kind !== 'mcp' ||
          view === undefined ||
          view.missing.length > 0 ||
          !(view.package as McpPackageSummary).credentialIds.includes(credentialId)
        ) {
          throw new CatalogModuleError(
            'forbidden',
            'The MCP definition does not reference this credential.',
            'mcp_secret_not_bound',
            { credentialId, resourceId }
          );
        }
      }
      if (credential.status !== 'active') {
        throw new CatalogModuleError(
          'credential_unresolved',
          'The credential is not active. Set its secret or create a new reference.',
          'credential_not_active'
        );
      }
      this.#assertCredentialSource(credential.source, credentialId);
      const value = await this.#secretStore.read({ credentialId });
      return { credentialId, version: credential.version, value };
    });
  }
}

/** Public SecretReader facade. Authorization runs before metadata or vault reads. */
export function createSecretReader(service: SqliteCatalogService): SecretReader {
  return {
    read: (context, ref) => service.readSecret(context, ref),
    readWithVersion: (context, ref) => service.readSecretWithVersion(context, ref)
  };
}

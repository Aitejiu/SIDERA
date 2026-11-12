import { randomUUID } from 'node:crypto';

import type {
  ModelSelection,
  RuntimeDescriptor,
  ThinkingSelection
} from '@workbench/runtime';

import {
  CatalogModuleError,
  type CatalogService,
  type CredentialDraft,
  type CredentialReadContext,
  type CredentialRef,
  type CredentialSource,
  type CredentialSummary,
  type LocalCredentialSource,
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
import {
  CatalogStore,
  type CatalogDatabase,
  type CredentialRecord,
  type ResourceRecord,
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
  'resources'
] as const;
const RUNTIME_CONFIG_DRAFT_KEYS = [
  'name',
  'description',
  'runtimeId',
  'model',
  'thinking',
  'credentialIds',
  'nativeDefaults'
] as const;
const RESOURCE_DRAFT_KEYS = ['kind', 'name', 'description', 'configuration'] as const;
const CREDENTIAL_DRAFT_KEYS = ['alias', 'source', 'secret'] as const;

const RESOURCE_KINDS = new Set<ResourceKind>(['skill', 'mcp', 'integration', 'memory']);

interface EffectiveRole {
  readonly runtimeConfig?: RuntimeConfigRecord;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly modelSource: string;
  readonly thinkingSource: string;
  readonly skills: readonly {
    readonly name: string;
    readonly path: string;
    readonly packageHash: string;
  }[];
  readonly mcp: readonly {
    readonly name: string;
    readonly transport: 'stdio' | 'http';
    readonly configurationHash: string;
  }[];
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

export interface SqliteCatalogServiceOptions {
  readonly database: CatalogDatabase;
  readonly secretStore: SecretStore;
  /** Host-selected local source; omitted keeps the legacy macos_keychain default. */
  readonly localCredentialSource?: LocalCredentialSource;
  readonly authorizer: SecretAuthorizer;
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
    const fields = this.#roleFields(draft);
    const roleId = this.#idFactory();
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
    const merged = this.#roleFields(draft, current);
    const result = this.#store.updateRole(id, expected, merged);
    return this.#updatedRole(result, id, expected);
  }

  async archiveRole(roleId: string, expectedRevision: number): Promise<RoleSummary> {
    const id = readUuid(roleId, 'roleId');
    const expected = readPositiveInt(expectedRevision, 'expectedRevision');
    const result = this.#store.archiveRole(id, expected);
    return this.#updatedRole(result, id, expected);
  }

  #updatedRole(result: UpdateResult<RoleRecord>, id: string, expected: number): RoleSummary {
    if (result.status === 'not_found') throw notFoundWithCode('role_not_found', 'Role', id);
    if (result.status === 'conflict') throw conflict('Role', id, expected, result.currentRevision);
    return this.#roleSummary(result.value);
  }

  #roleFields(draft: RoleDraft, current?: RoleRecord): {
    name: string;
    description: string;
    instructions: string;
    runtimeConfigId?: string;
    model?: ModelSelection;
    thinking?: ThinkingSelection;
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

    let resources = current?.resources ?? [];
    if (has(record, 'resources')) {
      resources = readResourceRefs(record.resources, 'resources');
      for (const ref of resources) {
        if (!this.#store.getResource(ref.resourceId, ref.revision)) {
          throw new CatalogModuleError(
            'invalid_request',
            `Resource '${ref.resourceId}' revision ${ref.revision} does not exist.`,
            'resource_missing',
            { resourceId: ref.resourceId, revision: ref.revision }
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
      resources: role.resources,
      missing: effective.missing,
      runnable: effective.missing.length === 0
    };
  }

  #effectiveRole(
    role: RoleRecord,
    control?: { model?: ModelSelection; thinking?: ThinkingSelection },
    overrides?: { model?: ModelSelection; thinking?: ThinkingSelection }
  ): EffectiveRole {
    const missing: string[] = [];
    if (role.name.trim() === '') missing.push('name');
    if (role.instructions.trim() === '') missing.push('instructions');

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

    if (runtimeConfig?.runtimeId === undefined) {
      if (runtimeConfig) missing.push('runtime');
    } else {
      missing.push(...this.#runtimeRegistrationMissing(runtimeConfig.runtimeId));
    }
    if (runtimeConfig) {
      missing.push(...this.#credentialReadinessMissing(runtimeConfig.credentialIds));
    }

    const skills: { name: string; path: string; packageHash: string }[] = [];
    const mcp: { name: string; transport: 'stdio' | 'http'; configurationHash: string }[] = [];
    for (const reference of role.resources) {
      const resource = this.#store.getResource(reference.resourceId, reference.revision);
      if (!resource) {
        missing.push(`resource:${reference.resourceId}@${reference.revision}`);
        continue;
      }
      if (resource.name.trim() === '') missing.push(`resource:${reference.resourceId}:name`);
      if (resource.kind === 'skill') {
        const path = resource.configuration.path;
        const packageHash = resource.configuration.packageHash;
        if (typeof path !== 'string' || path.trim() === '') {
          missing.push(`resource:${reference.resourceId}:path`);
        }
        if (typeof packageHash !== 'string' || packageHash.trim() === '') {
          missing.push(`resource:${reference.resourceId}:packageHash`);
        }
        if (typeof path === 'string' && typeof packageHash === 'string') {
          skills.push({ name: resource.name, path, packageHash });
        }
      } else if (resource.kind === 'mcp') {
        const transport = resource.configuration.transport;
        const configurationHash = resource.configuration.configurationHash;
        if (transport !== 'stdio' && transport !== 'http') {
          missing.push(`resource:${reference.resourceId}:transport`);
        }
        if (typeof configurationHash !== 'string' || configurationHash.trim() === '') {
          missing.push(`resource:${reference.resourceId}:configurationHash`);
        }
        if ((transport === 'stdio' || transport === 'http') && typeof configurationHash === 'string') {
          mcp.push({ name: resource.name, transport, configurationHash });
        }
      } else if (resource.kind === undefined) {
        missing.push(`resource:${reference.resourceId}:kind`);
      }
    }

    return {
      ...(runtimeConfig === undefined ? {} : { runtimeConfig }),
      ...(model === undefined ? {} : { model }),
      ...(thinkingChoice.value === undefined ? {} : { thinking: thinkingChoice.value }),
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
    missing.push(...this.#credentialReadinessMissing(config.credentialIds));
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
    return this.#resourceSummary(this.#store.createResource(this.#idFactory(), fields));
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
    const fields = this.#resourceFields(draft, current);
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

  #resourceFields(
    draft: ResourceDraft,
    current?: ResourceRecord
  ): {
    kind?: ResourceKind;
    name: string;
    description: string;
    configuration: Readonly<Record<string, unknown>>;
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
    return { ...(kind === undefined ? {} : { kind }), name, description, configuration };
  }

  #resourceSummary(resource: ResourceRecord): ResourceSummary {
    const missing: string[] = [];
    if (resource.name.trim() === '') missing.push('name');
    if (resource.kind === undefined) missing.push('kind');
    if (resource.kind === 'skill') {
      if (typeof resource.configuration.path !== 'string' || resource.configuration.path.trim() === '') {
        missing.push('path');
      }
      if (
        typeof resource.configuration.packageHash !== 'string' ||
        resource.configuration.packageHash.trim() === ''
      ) {
        missing.push('packageHash');
      }
    }
    if (resource.kind === 'mcp') {
      const transport = resource.configuration.transport;
      if (transport !== 'stdio' && transport !== 'http') missing.push('transport');
      if (
        typeof resource.configuration.configurationHash !== 'string' ||
        resource.configuration.configurationHash.trim() === ''
      ) {
        missing.push('configurationHash');
      }
    }
    return {
      resourceId: resource.resourceId,
      ...(resource.kind === undefined ? {} : { kind: resource.kind }),
      name: resource.name,
      description: resource.description,
      revision: resource.revision,
      createdAt: resource.createdAt,
      updatedAt: resource.updatedAt,
      archived: resource.archived,
      configuration: resource.configuration,
      missing: unique(missing),
      runnable: missing.length === 0
    };
  }

  // ---- resolution ----

  async resolveExecution(request: ResolveExecutionRequest): Promise<ResolvedExecutionAssignment> {
    if (!isRecord(request)) invalid('resolve request must be an object.');
    for (const key of Object.keys(request)) {
      if (key !== 'roleRef' && key !== 'control' && key !== 'overrides') {
        invalid(`resolve request contains unknown field '${key}'.`, { field: key });
      }
    }
    if (!isRecord(request.roleRef)) invalid("'roleRef' is required.");
    for (const key of Object.keys(request.roleRef)) {
      if (key !== 'roleId' && key !== 'revision') {
        invalid(`'roleRef' contains unknown field '${key}'.`, { field: key });
      }
    }
    const roleId = readUuid(request.roleRef.roleId, 'roleRef.roleId');
    const revision = readPositiveInt(request.roleRef.revision, 'roleRef.revision');
    const role = this.#store.getRole(roleId, revision);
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
      instructions: role.instructions.trim() === '' ? [] : [role.instructions],
      skills: effective.skills,
      mcp: effective.mcp,
      ...(effective.runtimeConfig === undefined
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
        thinking: effective.thinkingSource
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
  ): { model?: ModelSelection; thinking?: ThinkingSelection } {
    if (!isRecord(value)) invalid(`'${field}' must be an object.`, { field });
    for (const key of Object.keys(value)) {
      if (key !== 'model' && key !== 'thinking') {
        invalid(`'${field}' contains unknown field '${key}'.`, { field });
      }
    }
    return {
      ...(value.model === undefined ? {} : { model: readModel(value.model, `${field}.model`) }),
      ...(value.thinking === undefined
        ? {}
        : { thinking: readThinking(value.thinking, `${field}.thinking`) })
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
    const secret = record.secret === undefined ? undefined : readSecret(record.secret, 'secret');
    const credentialId = this.#idFactory();
    const ref: CredentialRef = { credentialId };

    return withCredentialLock(this.#database, credentialId, async () => {
      // The generated reference is persisted before any vault write so a failed
      // or uncertain write remains discoverable as pending/failed.
      const pending = this.#store.createCredential(credentialId, {
        alias,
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
        { alias, source, status: 'active' },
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

  #credentialSummary(credential: CredentialRecord): CredentialSummary {
    return {
      credentialId: credential.credentialId,
      alias: credential.alias,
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

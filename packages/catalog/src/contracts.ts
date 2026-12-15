import type {
  ExecutionPermissionMode,
  McpDefinition,
  McpDefinitionRead,
  ModelSelection,
  ResolvedExecutionSettings,
  RuntimeAuthSource,
  RuntimeDescriptor,
  SkillPackageInput,
  SkillPackageManifest,
  SkillPackageRead,
  ThinkingSelection,
  Uuid
} from '@sidera/runtime';

/** Stable role identity plus the revision that was read. */
export interface RoleRef {
  readonly roleId: Uuid;
  readonly revision: number;
}

export interface RuntimeConfigRef {
  readonly runtimeConfigId: Uuid;
  readonly revision: number;
}

export interface ResourceRef {
  readonly resourceId: Uuid;
  readonly revision: number;
}

export interface CredentialRef {
  readonly credentialId: Uuid;
}

export type ResourceKind = 'skill' | 'mcp' | 'integration' | 'memory';
export const MANAGED_MEMORY_PRESET = 'memory-connection-v1' as const;
export type ManagedMemoryPreset = typeof MANAGED_MEMORY_PRESET;
export interface ManagedMemoryDraft {
  readonly name: string;
  readonly description?: string;
  readonly ownership?: ResourceOwnership;
}
export type ManagedMemoryPrepareDefinition = (resourceId: Uuid) => Promise<McpDefinition> | McpDefinition;
export interface ManagedMemoryService {
  create(draft: ManagedMemoryDraft, prepareDefinition: ManagedMemoryPrepareDefinition): Promise<ResourceSummary>;
}
export function isManagedMemoryPreset(
  configuration: Readonly<Record<string, unknown>> | undefined
): boolean {
  return configuration?.workbenchPreset === MANAGED_MEMORY_PRESET;
}
export type CredentialUsage = 'model-provider' | 'mcp';

export type ResourceOwnership =
  | { readonly kind: 'shared' }
  | { readonly kind: 'role'; readonly roleId: Uuid };

export type ResourcePackageInput = SkillPackageInput | McpDefinition;
export type ResourcePackageBody = SkillPackageRead | McpDefinitionRead;

export interface RoleSummary {
  readonly roleId: Uuid;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly runtimeConfigId?: Uuid;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly avatar?: string;
  readonly studioAuthority?: boolean;
  readonly resources: readonly ResourceRef[];
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

/** Draft fields may be absent; saving does not probe a model or read secrets. */
export interface RoleDraft {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly runtimeConfigId?: Uuid | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  readonly permissionMode?: ExecutionPermissionMode | null;
  /** Emoji, palette token or short label; null clears it. */
  readonly avatar?: string | null;
  readonly studioAuthority?: boolean;
  readonly resources?: readonly ResourceRef[];
}

export interface RuntimeDefaults {
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
}

export interface RuntimeConfigSummary {
  readonly runtimeConfigId: Uuid;
  readonly name: string;
  readonly description: string;
  readonly runtimeId?: Uuid;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  /** Omitted keeps legacy credentialIds semantics. */
  readonly authSource?: RuntimeAuthSource;
  readonly credentialIds: readonly Uuid[];
  readonly nativeDefaults?: RuntimeDefaults;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RuntimeConfigDraft {
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId?: Uuid | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  /** Explicit native-current vs Workbench credential choice; null clears to legacy. */
  readonly authSource?: RuntimeAuthSource | null;
  readonly credentialIds?: readonly Uuid[];
  readonly nativeDefaults?: RuntimeDefaults | null;
}

export interface McpPackageSummary {
  readonly format: 'sidera-mcp-v1';
  readonly transport: 'stdio' | 'http';
  readonly enabled: boolean;
  readonly digest: string;
  readonly credentialIds: readonly Uuid[];
}

export interface ResourceSummary {
  readonly resourceId: Uuid;
  readonly kind?: ResourceKind;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly ownership?: ResourceOwnership;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly package?: SkillPackageManifest | McpPackageSummary;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface ResourceDraft {
  readonly kind?: ResourceKind;
  readonly name?: string;
  readonly description?: string;
  readonly ownership?: ResourceOwnership;
  readonly configuration?: Readonly<Record<string, unknown>>;
}

export type LocalCredentialSource = 'macos_keychain' | 'linux_secret_service';
export type CredentialSource = LocalCredentialSource | 'native_account';
export type CredentialStatus = 'pending' | 'active' | 'revoked' | 'failed';

export interface CredentialSummary {
  readonly credentialId: Uuid;
  readonly alias: string;
  readonly usage?: CredentialUsage;
  /** Optional provider identifier (e.g. 'anthropic', 'openai', 'openrouter') for model-provider credentials. */
  readonly providerId?: string;
  readonly source: CredentialSource;
  readonly status: CredentialStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly replacesId?: Uuid;
  readonly failureCode?: string;
}

export interface CredentialDraft {
  readonly alias?: string;
  readonly usage?: CredentialUsage;
  /** Optional provider identifier (1-120 chars, /^[a-z0-9][a-z0-9._-]*$/); only for model-provider usage; null/undefined treated as omitted. */
  readonly providerId?: string | null;
  readonly source?: CredentialSource;
  /** Accepted on create/rotate only; never stored in SQLite or returned in DTOs. */
  readonly secret?: string;
}

export type CreateCredentialInput = CredentialDraft;

export interface CredentialReadContext {
  readonly actor: 'local-owner';
  readonly purpose: 'execution' | 'credential-check' | 'mcp' | 'mcp-probe';
  readonly scopeId?: Uuid;
  readonly roleRevision?: number;
  readonly resourceRef?: ResourceRef;
}

export type ResourceAuthorizeAction = 'read' | 'manage' | 'execute';

export interface ResourceAuthorizeContext {
  readonly actor: 'local-owner';
  readonly action: ResourceAuthorizeAction;
  readonly resourceId: Uuid;
  readonly revision: number;
  readonly kind: ResourceKind;
  readonly ownership: ResourceOwnership;
  readonly roleId?: Uuid;
  readonly runtimeId?: Uuid;
  readonly scopeId?: Uuid;
  readonly roleRevision?: number;
}

export interface ResourceAuthorizer {
  authorize(context: ResourceAuthorizeContext): void | Promise<void>;
}

export interface SecretStore {
  putNew(ref: CredentialRef, secret: string): Promise<void>;
  replaceOwned(ref: CredentialRef, secret: string): Promise<void>;
  read(ref: CredentialRef): Promise<string>;
  deleteOwned(ref: CredentialRef): Promise<void>;
}

export interface SecretAuthorizer {
  authorize(context: CredentialReadContext, ref: CredentialRef): void | Promise<void>;
}

export interface VersionedSecret {
  readonly credentialId: Uuid;
  readonly version: number;
  readonly value: string;
}

export interface SecretReader {
  read(context: CredentialReadContext, ref: CredentialRef): Promise<string>;
  /** Controlled internal read for a runtime preparation; never exposed as a normal DTO. */
  readWithVersion(context: CredentialReadContext, ref: CredentialRef): Promise<VersionedSecret>;
}

export interface ResolvedExecutionAssignment {
  readonly role: RoleRef;
  readonly runtimeConfig?: RuntimeConfigRef;
  /** Selected installation from the resolved runtime-config snapshot. */
  readonly runtimeId?: Uuid;
  /** Stable opaque configuration scope; the role id in v1. */
  readonly scopeId: Uuid;
  readonly settings: ResolvedExecutionSettings;
  readonly configHash: string;
  /** Where each effective field came from: control, chat override, role, runtime config or native default. */
  readonly fieldSources: Readonly<Record<string, string>>;
  readonly runnable: boolean;
  readonly missing: readonly string[];
}

export interface ResourceManageContext {
  readonly actor: 'local-owner';
  readonly action: 'manage';
  readonly roleId?: Uuid;
}

export interface ResourceExecutionContext {
  readonly actor: 'local-owner';
  readonly action: 'execute';
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly roleId: Uuid;
  readonly roleRevision: number;
  readonly resourceRef: ResourceRef;
}

export type ResourceReadContext = ResourceManageContext | ResourceExecutionContext;

export interface ResolveExecutionRequest {
  readonly roleRef: RoleRef;
  /** Current confirmed control values, e.g. an explicit test request. */
  readonly control?: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
    readonly permissionMode?: ExecutionPermissionMode;
  };
  /** Chat-level overrides. */
  readonly overrides?: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
    readonly permissionMode?: ExecutionPermissionMode;
  };
  /**
   * Opt-in admission check for a caller that must use the current role head.
   * When true, the requested revision must still be the current head and the
   * role must not be archived; the assignment is resolved from that same
   * synchronous read. Historical pinned resolution remains the default.
   */
  readonly requireCurrentRoleRevision?: true;
}

/**
 * Catalog public entry. It owns role/runtime-config/resource/credential
 * metadata persistence and resolves one execution snapshot; it must not start
 * a model, read a secret or touch a native process.
 */
export interface CatalogService {
  listRoles(options?: { readonly includeArchived?: boolean }): Promise<readonly RoleSummary[]>;
  getRole(reference: { readonly roleId: Uuid; readonly revision?: number }): Promise<RoleSummary>;
  createRole(draft: RoleDraft): Promise<RoleSummary>;
  updateRole(roleId: Uuid, expectedRevision: number, draft: RoleDraft): Promise<RoleSummary>;
  archiveRole(roleId: Uuid, expectedRevision: number): Promise<RoleSummary>;
  unarchiveRole?(roleId: Uuid, expectedRevision: number): Promise<RoleSummary>;

  listRuntimeConfigs(options?: {
    readonly includeArchived?: boolean;
  }): Promise<readonly RuntimeConfigSummary[]>;
  getRuntimeConfig(reference: {
    readonly runtimeConfigId: Uuid;
    readonly revision?: number;
  }): Promise<RuntimeConfigSummary>;
  createRuntimeConfig(draft: RuntimeConfigDraft): Promise<RuntimeConfigSummary>;
  updateRuntimeConfig(
    runtimeConfigId: Uuid,
    expectedRevision: number,
    draft: RuntimeConfigDraft
  ): Promise<RuntimeConfigSummary>;
  archiveRuntimeConfig(
    runtimeConfigId: Uuid,
    expectedRevision: number
  ): Promise<RuntimeConfigSummary>;

  listResources(options?: {
    readonly includeArchived?: boolean;
  }): Promise<readonly ResourceSummary[]>;
  getResource(reference: {
    readonly resourceId: Uuid;
    readonly revision?: number;
  }): Promise<ResourceSummary>;
  createResource(draft: ResourceDraft): Promise<ResourceSummary>;
  updateResource(
    resourceId: Uuid,
    expectedRevision: number,
    draft: ResourceDraft
  ): Promise<ResourceSummary>;
  archiveResource(resourceId: Uuid, expectedRevision: number): Promise<ResourceSummary>;
  saveResourcePackage(
    resourceId: Uuid,
    expectedRevision: number,
    context: ResourceManageContext,
    data: ResourcePackageInput
  ): Promise<ResourceSummary>;
  readResourcePackage(
    ref: ResourceRef,
    context: ResourceReadContext
  ): Promise<ResourcePackageBody>;

  resolveExecution(request: ResolveExecutionRequest): Promise<ResolvedExecutionAssignment>;

  listCredentials(options?: { readonly includeRevoked?: boolean }): Promise<readonly CredentialSummary[]>;
  getCredential(credentialId: Uuid): Promise<CredentialSummary>;
  createCredential(draft: CredentialDraft): Promise<CredentialSummary>;
  setCredentialSecret(
    credentialId: Uuid,
    expectedVersion: number,
    secret: string
  ): Promise<CredentialSummary>;
  revokeCredential(credentialId: Uuid, expectedVersion: number): Promise<CredentialSummary>;
}

export type CatalogModuleErrorCode =
  | 'catalog_unavailable'
  | 'invalid_request'
  | 'role_not_found'
  | 'runtime_config_not_found'
  | 'resource_not_found'
  | 'resource_store_unavailable'
  | 'resource_package_missing'
  | 'resource_package_damaged'
  | 'resource_ownership_denied'
  | 'resource_body_unsupported'
  | 'credential_not_found'
  | 'credential_usage_mismatch'
  | 'revision_conflict'
  | 'credential_source_unavailable'
  | 'credential_already_exists'
  | 'credential_unresolved'
  | 'credential_store_locked'
  | 'credential_store_unavailable'
  | 'credential_write_unknown'
  | 'forbidden';

export class CatalogModuleError extends Error {
  readonly code: CatalogModuleErrorCode;
  readonly reasonCode?: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: CatalogModuleErrorCode,
    message: string,
    reasonCode?: string,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'CatalogModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
    this.details = details;
  }
}

export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export type RuntimeDescriptionProvider = () => readonly RuntimeDescriptor[];

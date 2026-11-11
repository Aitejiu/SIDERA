import type {
  ModelSelection,
  ResolvedExecutionSettings,
  RuntimeDescriptor,
  Uuid
} from '@workbench/runtime';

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

export interface RoleSummary {
  readonly roleId: Uuid;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly runtimeConfigId: Uuid;
  readonly model?: ModelSelection;
}

export interface RoleDraft {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly runtimeConfigId: Uuid;
  readonly model?: ModelSelection;
  readonly resourceIds?: readonly Uuid[];
}

export interface ResolvedExecutionAssignment {
  readonly role: RoleRef;
  readonly settings: ResolvedExecutionSettings;
  readonly configHash: string;
  /** Where each effective field came from: chat override, role, runtime config or native default. */
  readonly fieldSources: Readonly<Record<string, string>>;
}

export interface ResolveExecutionRequest {
  readonly roleRef: RoleRef;
  /** Chat-level overrides. Only model/thinking fields are overridable in v1. */
  readonly overrides?: {
    readonly model?: ModelSelection;
  };
}

/**
 * Catalog public entry. It owns role/resource/config persistence and resolves
 * one execution snapshot; it must not start a model or a native process.
 */
export interface CatalogService {
  listRoles(): Promise<readonly RoleSummary[]>;
  getRole(reference: { readonly roleId: Uuid; readonly revision?: number }): Promise<RoleSummary>;
  saveRole(draft: RoleDraft): Promise<RoleSummary>;
  listRuntimeDescriptions(): Promise<readonly RuntimeDescriptor[]>;
  resolveExecution(request: ResolveExecutionRequest): Promise<ResolvedExecutionAssignment>;
}

export type CatalogModuleErrorCode =
  | 'catalog_unavailable'
  | 'role_not_found'
  | 'invalid_request';

export class CatalogModuleError extends Error {
  readonly code: CatalogModuleErrorCode;
  readonly reasonCode?: string;

  constructor(code: CatalogModuleErrorCode, message: string, reasonCode?: string) {
    super(message);
    this.name = 'CatalogModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const catalogMigrations: readonly ModuleMigration[] = [];

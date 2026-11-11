import {
  CatalogModuleError,
  type CatalogService,
  type ModuleMigration,
  type ResolveExecutionRequest,
  type ResolvedExecutionAssignment,
  type RoleDraft,
  type RoleSummary
} from './contracts.js';
import type { RuntimeDescriptor, Uuid } from '@workbench/runtime';

class UnavailableCatalogService implements CatalogService {
  async listRoles(): Promise<readonly RoleSummary[]> {
    throw this.#unavailable();
  }

  async getRole(_reference: { roleId: Uuid; revision?: number }): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async saveRole(_draft: RoleDraft): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async listRuntimeDescriptions(): Promise<readonly RuntimeDescriptor[]> {
    throw this.#unavailable();
  }

  async resolveExecution(
    _request: ResolveExecutionRequest
  ): Promise<ResolvedExecutionAssignment> {
    throw this.#unavailable();
  }

  #unavailable(): CatalogModuleError {
    return new CatalogModuleError(
      'catalog_unavailable',
      'Catalog persistence is not available in this build.',
      'not_implemented'
    );
  }
}

export interface CatalogModule {
  readonly service: CatalogService;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: 'available' | 'not_implemented';
}

export interface CatalogModuleOptions {
  /** Injected by the product composition or a headless host. */
  readonly service?: CatalogService;
}

/**
 * Create the Catalog module without opening a database, reading credentials or
 * contacting a runtime. The default service reports `not_implemented` rather
 * than returning invented roles.
 */
export function createCatalogModule(options: CatalogModuleOptions = {}): CatalogModule {
  return Object.freeze({
    service: options.service ?? new UnavailableCatalogService(),
    migrations: Object.freeze([]) satisfies readonly ModuleMigration[],
    availability: options.service ? ('available' as const) : ('not_implemented' as const)
  });
}

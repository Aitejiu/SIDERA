import {
  CatalogModuleError,
  type CatalogService,
  type CredentialDraft,
  type CredentialReadContext,
  type CredentialRef,
  type CredentialSummary,
  type LocalCredentialSource,
  type ManagedMemoryDraft,
  type ManagedMemoryPrepareDefinition,
  type ManagedMemoryService,
  type ModuleMigration,
  type ResolvedExecutionAssignment,
  type ResolveExecutionRequest,
  type ResourceDraft,
  type ResourcePackageBody,
  type ResourceReadContext,
  type ResourceRef,
  type ResourceSummary,
  type RoleDraft,
  type RoleSummary,
  type RuntimeConfigDraft,
  type RuntimeConfigSummary,
  type RuntimeDescriptionProvider,
  type ResourceAuthorizer,
  type SecretAuthorizer,
  type SecretReader,
  type SecretStore
} from './contracts.js';
import {
  DenyAllSecretAuthorizer,
  createUnavailableSecretStore
} from './credentials.js';
import { catalogMigrations } from './migrations.js';
import { createSecretReader, SqliteCatalogService } from './service.js';
import type { CatalogDatabase } from './store.js';

class UnavailableCatalogService implements CatalogService {
  async listRoles(): Promise<readonly RoleSummary[]> {
    throw this.#unavailable();
  }

  async getRole(): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async createRole(_draft: RoleDraft): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async updateRole(): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async archiveRole(): Promise<RoleSummary> {
    throw this.#unavailable();
  }

  async listRuntimeConfigs(): Promise<readonly RuntimeConfigSummary[]> {
    throw this.#unavailable();
  }

  async getRuntimeConfig(): Promise<RuntimeConfigSummary> {
    throw this.#unavailable();
  }

  async createRuntimeConfig(_draft: RuntimeConfigDraft): Promise<RuntimeConfigSummary> {
    throw this.#unavailable();
  }

  async updateRuntimeConfig(): Promise<RuntimeConfigSummary> {
    throw this.#unavailable();
  }

  async archiveRuntimeConfig(): Promise<RuntimeConfigSummary> {
    throw this.#unavailable();
  }

  async listResources(): Promise<readonly ResourceSummary[]> {
    throw this.#unavailable();
  }

  async getResource(): Promise<ResourceSummary> {
    throw this.#unavailable();
  }

  async createResource(_draft: ResourceDraft): Promise<ResourceSummary> {
    throw this.#unavailable();
  }

  async updateResource(): Promise<ResourceSummary> {
    throw this.#unavailable();
  }

  async archiveResource(): Promise<ResourceSummary> {
    throw this.#unavailable();
  }

  async saveResourcePackage(): Promise<ResourceSummary> {
    throw this.#unavailable();
  }

  async readResourcePackage(
    _ref: ResourceRef,
    _context: ResourceReadContext
  ): Promise<ResourcePackageBody> {
    throw this.#unavailable();
  }

  async resolveExecution(_request: ResolveExecutionRequest): Promise<ResolvedExecutionAssignment> {
    throw this.#unavailable();
  }

  async listCredentials(): Promise<readonly CredentialSummary[]> {
    throw this.#unavailable();
  }

  async getCredential(): Promise<CredentialSummary> {
    throw this.#unavailable();
  }

  async createCredential(_draft: CredentialDraft): Promise<CredentialSummary> {
    throw this.#unavailable();
  }

  async setCredentialSecret(): Promise<CredentialSummary> {
    throw this.#unavailable();
  }

  async revokeCredential(): Promise<CredentialSummary> {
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

const unavailableSecretReader: SecretReader = {
  async read(_context: CredentialReadContext, _ref: CredentialRef): Promise<string> {
    throw new CatalogModuleError(
      'credential_store_unavailable',
      'No credential reader is configured in this process.',
      'secret_reader_unavailable'
    );
  },
  async readWithVersion(
    _context: CredentialReadContext,
    _ref: CredentialRef
  ): Promise<never> {
    throw new CatalogModuleError(
      'credential_store_unavailable',
      'No credential reader is configured in this process.',
      'secret_reader_unavailable'
    );
  }
};

export interface CatalogModule {
  readonly service: CatalogService;
  readonly secrets: SecretReader;
  /** Host-only managed preset publication; absent when no package store is configured. */
  readonly managedMemory?: ManagedMemoryService;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: 'available' | 'not_implemented';
}

export interface CatalogModuleOptions {
  /** Injected by the product composition or a headless host. */
  readonly service?: CatalogService;
  readonly secrets?: SecretReader;
  /** Explicit storage factory: the server injects its existing SQLite handle. */
  readonly database?: CatalogDatabase;
  readonly secretStore?: SecretStore;
  /** Host-selected local source; omitted keeps the legacy macos_keychain default. */
  readonly localCredentialSource?: LocalCredentialSource;
  readonly authorizer?: SecretAuthorizer;
  readonly resourceAuthorizer?: ResourceAuthorizer;
  /** Catalog-owned package root; omitted keeps metadata-only operation. */
  readonly resourceRoot?: string;
  readonly runtimeDescriptions?: RuntimeDescriptionProvider;
  readonly clock?: () => string;
  readonly idFactory?: () => string;
}

/**
 * Create the Catalog module without opening a database, reading credentials or
 * contacting a runtime. The default service reports `not_implemented` rather
 * than returning invented roles.
 */
export function createCatalogModule(options: CatalogModuleOptions = {}): CatalogModule {
  if (options.service) {
    return Object.freeze({
      service: options.service,
      secrets: options.secrets ?? unavailableSecretReader,
      migrations: catalogMigrations,
      availability: 'available' as const
    });
  }

  if (options.database) {
    const service = new SqliteCatalogService({
      database: options.database,
      secretStore: options.secretStore ?? createUnavailableSecretStore(),
      ...(options.localCredentialSource === undefined
        ? {}
        : { localCredentialSource: options.localCredentialSource }),
      authorizer: options.authorizer ?? new DenyAllSecretAuthorizer(),
      ...(options.resourceRoot === undefined ? {} : { resourceRoot: options.resourceRoot }),
      ...(options.resourceAuthorizer === undefined
        ? {}
        : { resourceAuthorizer: options.resourceAuthorizer }),
      ...(options.runtimeDescriptions === undefined
        ? {}
        : { runtimeDescriptions: options.runtimeDescriptions }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory })
    });
    return Object.freeze({
      service,
      secrets: options.secrets ?? createSecretReader(service),
      ...(options.resourceRoot === undefined
        ? {}
        : {
            managedMemory: Object.freeze({
              create: (draft: ManagedMemoryDraft, prepareDefinition: ManagedMemoryPrepareDefinition) =>
                service.createManagedMemory(draft, prepareDefinition)
            })
          }),
      migrations: catalogMigrations,
      availability: 'available' as const
    });
  }

  return Object.freeze({
    service: new UnavailableCatalogService(),
    secrets: options.secrets ?? unavailableSecretReader,
    migrations: catalogMigrations,
    availability: 'not_implemented' as const
  });
}

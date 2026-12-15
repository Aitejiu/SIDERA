import {
  isExecutionPermissionMode,
  type ExecutionPermissionMode,
  type RuntimeAuthSource,
  type ModelSelection,
  type ThinkingSelection
} from '@sidera/runtime';

import type {
  CredentialSource,
  CredentialStatus,
  CredentialUsage,
  ResourceKind,
  ResourceOwnership,
  ResourceRef,
  RuntimeDefaults
} from './contracts.js';

export interface CatalogStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface CatalogDatabase {
  prepare(sql: string): CatalogStatement;
  exec(sql: string): void;
  transaction<T>(fn: () => T): () => T;
}

export interface RoleFields {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly runtimeConfigId?: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly avatar?: string;
  readonly studioAuthority: boolean;
  readonly resources: readonly ResourceRef[];
}

export interface RoleRecord extends RoleFields {
  readonly roleId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
}

export interface RuntimeConfigFields {
  readonly name: string;
  readonly description: string;
  readonly runtimeId?: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly authSource?: RuntimeAuthSource;
  readonly credentialIds: readonly string[];
  readonly nativeDefaults?: RuntimeDefaults;
}

export interface RuntimeConfigRecord extends RuntimeConfigFields {
  readonly runtimeConfigId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
}

export interface ResourceBodyFields {
  readonly bodyKind: 'skill' | 'mcp';
  readonly bodyJson: string;
  readonly bodyDigest: string;
  readonly commitId?: string;
  readonly totalBytes?: number;
  readonly fileCount?: number;
}

export interface ResourceFields {
  readonly kind?: ResourceKind;
  readonly name: string;
  readonly description: string;
  readonly ownership?: ResourceOwnership;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly body?: ResourceBodyFields;
}

export interface ResourceRecord extends ResourceFields {
  readonly resourceId: string;
  readonly revision: number;
  readonly ownership: ResourceOwnership;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
}

export interface CredentialFields {
  readonly alias: string;
  readonly usage?: CredentialUsage;
  readonly providerId?: string;
  readonly source: CredentialSource;
  readonly status: CredentialStatus;
  readonly replacesId?: string;
  readonly failureCode?: string;
}

export interface CredentialRecord extends CredentialFields {
  readonly credentialId: string;
  readonly usage: CredentialUsage;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type UpdateResult<T> =
  | { readonly status: 'updated'; readonly value: T }
  | { readonly status: 'conflict'; readonly currentRevision: number }
  | { readonly status: 'not_found' };

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  return JSON.parse(value) as T;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

function booleanValue(value: unknown): boolean {
  return numberValue(value) === 1;
}

interface JoinedRow {
  [key: string]: unknown;
}

function roleFromRow(row: JoinedRow): RoleRecord {
  return {
    roleId: String(row.role_id),
    revision: numberValue(row.revision),
    name: String(row.name),
    description: String(row.description),
    instructions: String(row.instructions),
    ...(optionalString(row.runtime_config_id) === undefined
      ? {}
      : { runtimeConfigId: optionalString(row.runtime_config_id) }),
    ...(row.model_json === null || row.model_json === undefined
      ? {}
      : { model: parseJson<ModelSelection | undefined>(row.model_json, undefined) }),
    ...(row.thinking_json === null || row.thinking_json === undefined
      ? {}
      : { thinking: parseJson<ThinkingSelection | undefined>(row.thinking_json, undefined) }),
    ...(isExecutionPermissionMode(row.permission_mode)
      ? { permissionMode: row.permission_mode }
      : {}),
    ...(optionalString(row.avatar) === undefined
      ? {}
      : { avatar: optionalString(row.avatar) }),
    studioAuthority: booleanValue(row.studio_authority ?? 0),
    resources: parseJson<ResourceRef[]>(row.resources_json, []),
    createdAt: String(row.head_created_at),
    updatedAt: String(row.head_updated_at),
    archived: booleanValue(row.archived)
  };
}

function runtimeConfigFromRow(row: JoinedRow): RuntimeConfigRecord {
  return {
    runtimeConfigId: String(row.runtime_config_id),
    revision: numberValue(row.revision),
    name: String(row.name),
    description: String(row.description),
    ...(optionalString(row.runtime_id) === undefined
      ? {}
      : { runtimeId: optionalString(row.runtime_id) }),
    ...(row.model_json === null || row.model_json === undefined
      ? {}
      : { model: parseJson<ModelSelection | undefined>(row.model_json, undefined) }),
    ...(row.thinking_json === null || row.thinking_json === undefined
      ? {}
      : { thinking: parseJson<ThinkingSelection | undefined>(row.thinking_json, undefined) }),
    ...(optionalString(row.auth_source) === undefined
      ? {}
      : { authSource: optionalString(row.auth_source) as RuntimeAuthSource }),
    credentialIds: parseJson<string[]>(row.credential_ids_json, []),
    ...(row.native_defaults_json === null || row.native_defaults_json === undefined
      ? {}
      : { nativeDefaults: parseJson<RuntimeDefaults | undefined>(row.native_defaults_json, undefined) }),
    createdAt: String(row.head_created_at),
    updatedAt: String(row.head_updated_at),
    archived: booleanValue(row.archived)
  };
}

function resourceFromRow(row: JoinedRow): ResourceRecord {
  const ownerKind = optionalString(row.owner_kind) === 'role' ? 'role' : 'shared';
  const ownerRoleId = optionalString(row.owner_role_id);
  const ownership: ResourceOwnership =
    ownerKind === 'role' && ownerRoleId !== undefined
      ? { kind: 'role', roleId: ownerRoleId }
      : { kind: 'shared' };
  const bodyKind = optionalString(row.body_kind);
  const bodyJson = optionalString(row.body_json);
  const bodyDigest = optionalString(row.body_digest);
  const body =
    (bodyKind === 'skill' || bodyKind === 'mcp') && bodyJson !== undefined && bodyDigest !== undefined
      ? {
          bodyKind: bodyKind as 'skill' | 'mcp',
          bodyJson,
          bodyDigest,
          ...(optionalString(row.commit_id) === undefined
            ? {}
            : { commitId: optionalString(row.commit_id) }),
          ...(typeof row.total_bytes === 'number' || row.total_bytes === null
            ? row.total_bytes === null
              ? {}
              : { totalBytes: numberValue(row.total_bytes) }
            : {}),
          ...(typeof row.file_count === 'number' || row.file_count === null
            ? row.file_count === null
              ? {}
              : { fileCount: numberValue(row.file_count) }
            : {})
        }
      : undefined;
  return {
    resourceId: String(row.resource_id),
    revision: numberValue(row.revision),
    ...(optionalString(row.kind) === undefined ? {} : { kind: row.kind as ResourceKind }),
    name: String(row.name),
    description: String(row.description),
    ownership,
    configuration: parseJson<Record<string, unknown>>(row.configuration_json, {}),
    ...(body === undefined ? {} : { body }),
    createdAt: String(row.head_created_at),
    updatedAt: String(row.head_updated_at),
    archived: booleanValue(row.archived)
  };
}

function credentialFromRow(row: JoinedRow): CredentialRecord {
  const providerId = optionalString(row.provider_id);
  return {
    credentialId: String(row.credential_id),
    version: numberValue(row.version),
    alias: String(row.alias),
    usage: (optionalString(row.usage) === 'mcp' ? 'mcp' : 'model-provider') as CredentialUsage,
    ...(providerId === undefined ? {} : { providerId }),
    source: row.source as CredentialSource,
    status: row.status as CredentialStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalString(row.replaces_id) === undefined
      ? {}
      : { replacesId: optionalString(row.replaces_id) }),
    ...(optionalString(row.failure_code) === undefined
      ? {}
      : { failureCode: optionalString(row.failure_code) })
  };
}

const ROLE_SELECT = `
  SELECT r.*, h.created_at AS head_created_at, h.updated_at AS head_updated_at,
         h.archived AS archived, h.current_revision AS current_revision
  FROM catalog_role_revisions r
  JOIN catalog_roles h ON h.role_id = r.role_id
`;

const RUNTIME_CONFIG_SELECT = `
  SELECT r.*, h.created_at AS head_created_at, h.updated_at AS head_updated_at,
         h.archived AS archived, h.current_revision AS current_revision
  FROM catalog_runtime_config_revisions r
  JOIN catalog_runtime_configs h ON h.runtime_config_id = r.runtime_config_id
`;

const RESOURCE_SELECT = `
  SELECT r.*, h.created_at AS head_created_at, h.updated_at AS head_updated_at,
         h.archived AS archived, h.current_revision AS current_revision,
         h.owner_kind AS owner_kind, h.owner_role_id AS owner_role_id
  FROM catalog_resource_revisions r
  JOIN catalog_resources h ON h.resource_id = r.resource_id
`;

export class CatalogStore {
  readonly #db: CatalogDatabase;
  readonly #now: () => string;

  constructor(db: CatalogDatabase, now: () => string = () => new Date().toISOString()) {
    this.#db = db;
    this.#now = now;
  }

  getRole(roleId: string, revision?: number): RoleRecord | undefined {
    const row = this.#db
      .prepare(`${ROLE_SELECT} WHERE r.role_id = ? AND r.revision = COALESCE(?, h.current_revision)`)
      .get(roleId, revision ?? null) as JoinedRow | undefined;
    return row ? roleFromRow(row) : undefined;
  }

  listRoles(includeArchived: boolean): readonly RoleRecord[] {
    const rows = this.#db
      .prepare(
        `${ROLE_SELECT} WHERE r.revision = h.current_revision AND (h.archived = 0 OR ? = 1)
         ORDER BY h.updated_at DESC`
      )
      .all(includeArchived ? 1 : 0) as JoinedRow[];
    return rows.map(roleFromRow);
  }

  createRole(roleId: string, fields: RoleFields): RoleRecord {
    const now = this.#now();
    const insert = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO catalog_roles (role_id, current_revision, archived, created_at, updated_at)
           VALUES (?, 1, 0, ?, ?)`
        )
        .run(roleId, now, now);
      this.#db
        .prepare(
          `INSERT INTO catalog_role_revisions
           (role_id, revision, name, description, instructions, runtime_config_id,
            model_json, thinking_json, permission_mode, avatar, studio_authority, resources_json, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          roleId,
          fields.name,
          fields.description,
          fields.instructions,
          fields.runtimeConfigId ?? null,
          fields.model === undefined ? null : JSON.stringify(fields.model),
          fields.thinking === undefined ? null : JSON.stringify(fields.thinking),
          fields.permissionMode ?? null,
          fields.avatar ?? null,
          fields.studioAuthority ? 1 : 0,
          JSON.stringify(fields.resources),
          now
        );
    });
    insert();
    return this.getRole(roleId)!;
  }

  updateRole(roleId: string, expectedRevision: number, fields: RoleFields): UpdateResult<RoleRecord> {
    const now = this.#now();
    const result = this.#db.transaction((): UpdateResult<RoleRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_roles WHERE role_id = ?')
        .get(roleId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };

      const next = current + 1;
      this.#db
        .prepare(
          `INSERT INTO catalog_role_revisions
           (role_id, revision, name, description, instructions, runtime_config_id,
            model_json, thinking_json, permission_mode, avatar, studio_authority, resources_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          roleId,
          next,
          fields.name,
          fields.description,
          fields.instructions,
          fields.runtimeConfigId ?? null,
          fields.model === undefined ? null : JSON.stringify(fields.model),
          fields.thinking === undefined ? null : JSON.stringify(fields.thinking),
          fields.permissionMode ?? null,
          fields.avatar ?? null,
          fields.studioAuthority ? 1 : 0,
          JSON.stringify(fields.resources),
          now
        );
      this.#db
        .prepare('UPDATE catalog_roles SET current_revision = ?, updated_at = ? WHERE role_id = ?')
        .run(next, now, roleId);
      return { status: 'updated', value: this.getRole(roleId)! };
    });
    return result();
  }

  archiveRole(roleId: string, expectedRevision: number): UpdateResult<RoleRecord> {
    return this.#setRoleArchived(roleId, expectedRevision, true);
  }

  unarchiveRole(roleId: string, expectedRevision: number): UpdateResult<RoleRecord> {
    return this.#setRoleArchived(roleId, expectedRevision, false);
  }

  #setRoleArchived(
    roleId: string,
    expectedRevision: number,
    archived: boolean
  ): UpdateResult<RoleRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<RoleRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_roles WHERE role_id = ?')
        .get(roleId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };
      this.#db
        .prepare('UPDATE catalog_roles SET archived = ?, updated_at = ? WHERE role_id = ?')
        .run(archived ? 1 : 0, now, roleId);
      return { status: 'updated', value: this.getRole(roleId)! };
    })();
  }

  getRuntimeConfig(runtimeConfigId: string, revision?: number): RuntimeConfigRecord | undefined {
    const row = this.#db
      .prepare(
        `${RUNTIME_CONFIG_SELECT}
         WHERE r.runtime_config_id = ? AND r.revision = COALESCE(?, h.current_revision)`
      )
      .get(runtimeConfigId, revision ?? null) as JoinedRow | undefined;
    return row ? runtimeConfigFromRow(row) : undefined;
  }

  listRuntimeConfigs(includeArchived: boolean): readonly RuntimeConfigRecord[] {
    const rows = this.#db
      .prepare(
        `${RUNTIME_CONFIG_SELECT}
         WHERE r.revision = h.current_revision AND (h.archived = 0 OR ? = 1)
         ORDER BY h.updated_at DESC`
      )
      .all(includeArchived ? 1 : 0) as JoinedRow[];
    return rows.map(runtimeConfigFromRow);
  }

  createRuntimeConfig(runtimeConfigId: string, fields: RuntimeConfigFields): RuntimeConfigRecord {
    const now = this.#now();
    const insert = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO catalog_runtime_configs
           (runtime_config_id, current_revision, archived, created_at, updated_at)
           VALUES (?, 1, 0, ?, ?)`
        )
        .run(runtimeConfigId, now, now);
      this.#insertRuntimeConfigRevision(runtimeConfigId, 1, fields, now);
    });
    insert();
    return this.getRuntimeConfig(runtimeConfigId)!;
  }

  updateRuntimeConfig(
    runtimeConfigId: string,
    expectedRevision: number,
    fields: RuntimeConfigFields
  ): UpdateResult<RuntimeConfigRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<RuntimeConfigRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_runtime_configs WHERE runtime_config_id = ?')
        .get(runtimeConfigId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };
      const next = current + 1;
      this.#insertRuntimeConfigRevision(runtimeConfigId, next, fields, now);
      this.#db
        .prepare(
          'UPDATE catalog_runtime_configs SET current_revision = ?, updated_at = ? WHERE runtime_config_id = ?'
        )
        .run(next, now, runtimeConfigId);
      return { status: 'updated', value: this.getRuntimeConfig(runtimeConfigId)! };
    })();
  }

  archiveRuntimeConfig(
    runtimeConfigId: string,
    expectedRevision: number
  ): UpdateResult<RuntimeConfigRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<RuntimeConfigRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_runtime_configs WHERE runtime_config_id = ?')
        .get(runtimeConfigId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };
      this.#db
        .prepare(
          'UPDATE catalog_runtime_configs SET archived = 1, updated_at = ? WHERE runtime_config_id = ?'
        )
        .run(now, runtimeConfigId);
      return { status: 'updated', value: this.getRuntimeConfig(runtimeConfigId)! };
    })();
  }

  #insertRuntimeConfigRevision(
    runtimeConfigId: string,
    revision: number,
    fields: RuntimeConfigFields,
    now: string
  ): void {
    this.#db
      .prepare(
        `INSERT INTO catalog_runtime_config_revisions
         (runtime_config_id, revision, name, description, runtime_id, model_json,
          thinking_json, auth_source, credential_ids_json, native_defaults_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        runtimeConfigId,
        revision,
        fields.name,
        fields.description,
        fields.runtimeId ?? null,
        fields.model === undefined ? null : JSON.stringify(fields.model),
        fields.thinking === undefined ? null : JSON.stringify(fields.thinking),
        fields.authSource ?? null,
        JSON.stringify(fields.credentialIds),
        fields.nativeDefaults === undefined ? null : JSON.stringify(fields.nativeDefaults),
        now
      );
  }

  getResource(resourceId: string, revision?: number): ResourceRecord | undefined {
    const row = this.#db
      .prepare(
        `${RESOURCE_SELECT}
         WHERE r.resource_id = ? AND r.revision = COALESCE(?, h.current_revision)`
      )
      .get(resourceId, revision ?? null) as JoinedRow | undefined;
    return row ? resourceFromRow(row) : undefined;
  }

  listResources(includeArchived: boolean): readonly ResourceRecord[] {
    const rows = this.#db
      .prepare(
        `${RESOURCE_SELECT}
         WHERE r.revision = h.current_revision AND (h.archived = 0 OR ? = 1)
         ORDER BY h.updated_at DESC`
      )
      .all(includeArchived ? 1 : 0) as JoinedRow[];
    return rows.map(resourceFromRow);
  }

  createResource(resourceId: string, fields: ResourceFields): ResourceRecord {
    const now = this.#now();
    const insert = this.#db.transaction(() => {
      const ownership = fields.ownership ?? { kind: 'shared' as const };
      this.#db
        .prepare(
          `INSERT INTO catalog_resources
           (resource_id, current_revision, archived, created_at, updated_at, owner_kind, owner_role_id)
           VALUES (?, 1, 0, ?, ?, ?, ?)`
        )
        .run(
          resourceId,
          now,
          now,
          ownership.kind,
          ownership.kind === 'role' ? ownership.roleId : null
        );
      this.#insertResourceRevision(resourceId, 1, fields, now);
    });
    insert();
    return this.getResource(resourceId)!;
  }

  updateResource(
    resourceId: string,
    expectedRevision: number,
    fields: ResourceFields
  ): UpdateResult<ResourceRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<ResourceRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_resources WHERE resource_id = ?')
        .get(resourceId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };
      const next = current + 1;
      this.#insertResourceRevision(resourceId, next, fields, now);
      this.#db
        .prepare('UPDATE catalog_resources SET current_revision = ?, updated_at = ? WHERE resource_id = ?')
        .run(next, now, resourceId);
      return { status: 'updated', value: this.getResource(resourceId)! };
    })();
  }

  archiveResource(resourceId: string, expectedRevision: number): UpdateResult<ResourceRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<ResourceRecord> => {
      const head = this.#db
        .prepare('SELECT current_revision FROM catalog_resources WHERE resource_id = ?')
        .get(resourceId) as { current_revision?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.current_revision);
      if (current !== expectedRevision) return { status: 'conflict', currentRevision: current };
      this.#db
        .prepare('UPDATE catalog_resources SET archived = 1, updated_at = ? WHERE resource_id = ?')
        .run(now, resourceId);
      return { status: 'updated', value: this.getResource(resourceId)! };
    })();
  }

  #insertResourceRevision(
    resourceId: string,
    revision: number,
    fields: ResourceFields,
    now: string
  ): void {
    this.#db
      .prepare(
        `INSERT INTO catalog_resource_revisions
         (resource_id, revision, kind, name, description, configuration_json, created_at,
          body_kind, body_json, body_digest, commit_id, total_bytes, file_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        resourceId,
        revision,
        fields.kind ?? null,
        fields.name,
        fields.description,
        JSON.stringify(fields.configuration),
        now,
        fields.body?.bodyKind ?? null,
        fields.body?.bodyJson ?? null,
        fields.body?.bodyDigest ?? null,
        fields.body?.commitId ?? null,
        fields.body?.totalBytes ?? null,
        fields.body?.fileCount ?? null
      );
  }

  getCredential(credentialId: string): CredentialRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM catalog_credentials WHERE credential_id = ?')
      .get(credentialId) as JoinedRow | undefined;
    return row ? credentialFromRow(row) : undefined;
  }

  listCredentials(includeRevoked: boolean): readonly CredentialRecord[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM catalog_credentials
         WHERE (status <> 'revoked' OR ? = 1)
         ORDER BY updated_at DESC`
      )
      .all(includeRevoked ? 1 : 0) as JoinedRow[];
    return rows.map(credentialFromRow);
  }

  createCredential(credentialId: string, fields: CredentialFields): CredentialRecord {
    const now = this.#now();
    const insert = this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO catalog_credentials
           (credential_id, version, alias, usage, provider_id, source, status, created_at, updated_at, replaces_id, failure_code)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          credentialId,
          fields.alias,
          fields.usage ?? 'model-provider',
          fields.providerId ?? null,
          fields.source,
          fields.status,
          now,
          now,
          fields.replacesId ?? null,
          fields.failureCode ?? null
        );
      this.#insertCredentialRevision(credentialId, 1, fields, now);
    });
    insert();
    return this.getCredential(credentialId)!;
  }

  updateCredential(
    credentialId: string,
    expectedVersion: number,
    fields: CredentialFields
  ): UpdateResult<CredentialRecord> {
    const now = this.#now();
    return this.#db.transaction((): UpdateResult<CredentialRecord> => {
      const head = this.#db
        .prepare('SELECT version FROM catalog_credentials WHERE credential_id = ?')
        .get(credentialId) as { version?: number } | undefined;
      if (!head) return { status: 'not_found' };
      const current = numberValue(head.version);
      if (current !== expectedVersion) return { status: 'conflict', currentRevision: current };
      const next = current + 1;
      this.#db
        .prepare(
          `UPDATE catalog_credentials
           SET version = ?, alias = ?, usage = ?, provider_id = ?, source = ?, status = ?, updated_at = ?,
               replaces_id = ?, failure_code = ?
           WHERE credential_id = ?`
        )
        .run(
          next,
          fields.alias,
          fields.usage ?? 'model-provider',
          fields.providerId ?? null,
          fields.source,
          fields.status,
          now,
          fields.replacesId ?? null,
          fields.failureCode ?? null,
          credentialId
        );
      this.#insertCredentialRevision(credentialId, next, fields, now);
      return { status: 'updated', value: this.getCredential(credentialId)! };
    })();
  }

  #insertCredentialRevision(
    credentialId: string,
    version: number,
    fields: CredentialFields,
    now: string
  ): void {
    this.#db
      .prepare(
        `INSERT INTO catalog_credential_revisions
         (credential_id, version, alias, usage, provider_id, source, status, created_at, replaces_id, failure_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        credentialId,
        version,
        fields.alias,
        fields.usage ?? 'model-provider',
        fields.providerId ?? null,
        fields.source,
        fields.status,
        now,
        fields.replacesId ?? null,
        fields.failureCode ?? null
      );
  }
}

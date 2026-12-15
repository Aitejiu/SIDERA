import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  CatalogModuleError,
  type CatalogModule,
  type CredentialDraft,
  type ResourceDraft,
  type ResourceManageContext,
  type ResourcePackageInput,
  type RoleDraft,
  type RuntimeConfigDraft
} from '@sidera/catalog';

import { advanceMountedRoles } from '../skill-updater.js';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CatalogModuleError('invalid_request', 'Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}

function expectedRevision(body: Record<string, unknown>): number {
  const value = body.expectedRevision;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new CatalogModuleError(
      'invalid_request',
      "'expectedRevision' must be a positive integer.",
      'invalid_input',
      { field: 'expectedRevision' }
    );
  }
  return value;
}

function queryRevision(query: unknown): number | undefined {
  if (typeof query !== 'object' || query === null) return undefined;
  const raw = (query as Record<string, unknown>).revision;
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new CatalogModuleError('invalid_request', "'revision' must be a positive integer.", 'invalid_input');
  }
  return value;
}

function queryBoolean(query: unknown, field: string): boolean | undefined {
  if (typeof query !== 'object' || query === null) return undefined;
  const raw = (query as Record<string, unknown>)[field];
  if (raw === undefined) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new CatalogModuleError('invalid_request', `'${field}' must be true or false.`, 'invalid_input');
}

function checkKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new CatalogModuleError(
        'invalid_request',
        `Request contains unknown field '${key}'.`,
        'invalid_input',
        { field: key }
      );
    }
  }
}

function draftWithout(body: Record<string, unknown>, field: string): Record<string, unknown> {
  const { [field]: _ignored, ...draft } = body;
  return draft;
}

function params(request: { params: unknown }): Record<string, string> {
  return request.params as Record<string, string>;
}

export const CATALOG_ERROR_STATUS: Readonly<Record<string, number>> = {
  catalog_unavailable: 503,
  invalid_request: 400,
  role_not_found: 404,
  runtime_config_not_found: 404,
  resource_not_found: 404,
  resource_store_unavailable: 503,
  resource_package_missing: 404,
  resource_package_damaged: 409,
  resource_ownership_denied: 403,
  resource_body_unsupported: 400,
  credential_usage_mismatch: 403,
  credential_not_found: 404,
  revision_conflict: 409,
  credential_source_unavailable: 409,
  credential_already_exists: 409,
  credential_unresolved: 409,
  credential_store_locked: 503,
  credential_store_unavailable: 503,
  credential_write_unknown: 502,
  forbidden: 403
};

export function registerCatalogRoutes(app: FastifyInstance, catalog: CatalogModule): void {
  const service = catalog.service;

  app.get('/api/roles', async (request) => ({
    data: await service.listRoles({
      includeArchived: queryBoolean(request.query, 'includeArchived')
    })
  }));
  app.post('/api/roles', async (request, reply) => {
    const role = await service.createRole(bodyObject(request.body) as RoleDraft);
    reply.code(201);
    return { data: role };
  });
  app.get('/api/roles/:roleId', async (request) => ({
    data: await service.getRole({
      roleId: params(request).roleId ?? '',
      revision: queryRevision(request.query)
    })
  }));
  app.patch('/api/roles/:roleId', async (request) => {
    const body = bodyObject(request.body);
    const revision = expectedRevision(body);
    const roleId = params(request).roleId ?? '';
    const draft = draftWithout(body, 'expectedRevision') as RoleDraft;
    let previousRuntimeConfigId: string | undefined;
    if ('runtimeConfigId' in draft && draft.runtimeConfigId !== undefined) {
      try {
        previousRuntimeConfigId = (await service.getRole({ roleId, revision })).runtimeConfigId;
      } catch {
        // Defer validation/not-found/conflict reporting to updateRole below.
      }
    }
    const updated = await service.updateRole(roleId, revision, draft);
    if (
      previousRuntimeConfigId !== undefined &&
      updated.runtimeConfigId !== previousRuntimeConfigId
    ) {
      try {
        const allRoles = await service.listRoles({ includeArchived: true });
        if (!allRoles.some((role) => role.runtimeConfigId === previousRuntimeConfigId)) {
          const previousConfig = await service.getRuntimeConfig({
            runtimeConfigId: previousRuntimeConfigId
          });
          if (!previousConfig.archived) {
            await service.archiveRuntimeConfig(
              previousConfig.runtimeConfigId,
              previousConfig.revision
            );
          }
        }
      } catch {
        // Best-effort cleanup so the primary role update never fails on concurrent config state.
      }
    }
    return { data: updated };
  });
  app.post('/api/roles/:roleId/archive', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedRevision']);
    return {
      data: await service.archiveRole(params(request).roleId ?? '', expectedRevision(body))
    };
  });
  app.post('/api/roles/:roleId/unarchive', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedRevision']);
    if (service.unarchiveRole === undefined) {
      throw new CatalogModuleError(
        'catalog_unavailable',
        'Role unarchive is not supported by this catalog service.'
      );
    }
    return {
      data: await service.unarchiveRole(params(request).roleId ?? '', expectedRevision(body))
    };
  });
  app.post('/api/roles/:roleId/resolve', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['revision', 'control', 'overrides']);
    const roleId = params(request).roleId ?? '';
    let revision: number | undefined;
    if (body.revision === undefined) {
      const current = await service.getRole({ roleId });
      revision = current.revision;
    } else {
      revision = queryRevision({ revision: body.revision });
    }
    if (revision === undefined) {
      throw new CatalogModuleError('invalid_request', "'revision' must be positive.", 'invalid_input');
    }
    return {
      data: await service.resolveExecution({
        roleRef: { roleId, revision },
        ...(body.control === undefined ? {} : { control: body.control as never }),
        ...(body.overrides === undefined ? {} : { overrides: body.overrides as never })
      })
    };
  });

  app.get('/api/runtime-configs', async (request) => ({
    data: await service.listRuntimeConfigs({
      includeArchived: queryBoolean(request.query, 'includeArchived')
    })
  }));
  app.post('/api/runtime-configs', async (request, reply) => {
    const config = await service.createRuntimeConfig(bodyObject(request.body) as RuntimeConfigDraft);
    reply.code(201);
    return { data: config };
  });
  app.get('/api/runtime-configs/:runtimeConfigId', async (request) => ({
    data: await service.getRuntimeConfig({
      runtimeConfigId: params(request).runtimeConfigId ?? '',
      revision: queryRevision(request.query)
    })
  }));
  app.patch('/api/runtime-configs/:runtimeConfigId', async (request) => {
    const body = bodyObject(request.body);
    const revision = expectedRevision(body);
    return {
      data: await service.updateRuntimeConfig(
        params(request).runtimeConfigId ?? '',
        revision,
        draftWithout(body, 'expectedRevision') as RuntimeConfigDraft
      )
    };
  });
  app.post('/api/runtime-configs/:runtimeConfigId/archive', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedRevision']);
    return {
      data: await service.archiveRuntimeConfig(
        params(request).runtimeConfigId ?? '',
        expectedRevision(body)
      )
    };
  });

  app.get('/api/resources', async (request) => ({
    data: await service.listResources({
      includeArchived: queryBoolean(request.query, 'includeArchived')
    })
  }));
  app.post('/api/resources', async (request, reply) => {
    const resource = await service.createResource(bodyObject(request.body) as ResourceDraft);
    reply.code(201);
    return { data: resource };
  });
  app.get('/api/resources/:resourceId', async (request) => ({
    data: await service.getResource({
      resourceId: params(request).resourceId ?? '',
      revision: queryRevision(request.query)
    })
  }));
  app.patch('/api/resources/:resourceId', async (request) => {
    const body = bodyObject(request.body);
    const revision = expectedRevision(body);
    return {
      data: await service.updateResource(
        params(request).resourceId ?? '',
        revision,
        draftWithout(body, 'expectedRevision') as ResourceDraft
      )
    };
  });
  app.post('/api/resources/:resourceId/archive', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedRevision']);
    return {
      data: await service.archiveResource(
        params(request).resourceId ?? '',
        expectedRevision(body)
      )
    };
  });

  app.put(
    '/api/resources/:resourceId/package',
    { bodyLimit: 12 * 1024 * 1024 },
    async (request) => {
      const body = bodyObject(request.body);
      checkKeys(body, ['expectedRevision', 'roleId', 'package']);
      const roleId = body.roleId;
      if (roleId !== undefined && typeof roleId !== 'string') {
        throw new CatalogModuleError('invalid_request', "'roleId' must be a UUID string.", 'invalid_input', {
          field: 'roleId'
        });
      }
      const context: ResourceManageContext = {
        actor: 'local-owner',
        action: 'manage',
        ...(roleId === undefined ? {} : { roleId })
      };
      const updated = await service.saveResourcePackage(
        params(request).resourceId ?? '',
        expectedRevision(body),
        context,
        body.package as ResourcePackageInput
      );
      await advanceMountedRoles(catalog, new Map([[updated.resourceId, updated.revision]]));
      return { data: updated };
    }
  );

  app.get('/api/resources/:resourceId/package', async (request) => {
    const revision = queryRevision(request.query);
    if (revision === undefined) {
      throw new CatalogModuleError('invalid_request', "'revision' is required.", 'invalid_input', {
        field: 'revision'
      });
    }
    const query = request.query;
    const rawRoleId =
      typeof query === 'object' && query !== null
        ? (query as Record<string, unknown>).roleId
        : undefined;
    if (rawRoleId !== undefined && typeof rawRoleId !== 'string') {
      throw new CatalogModuleError('invalid_request', "'roleId' must be a UUID string.", 'invalid_input', {
        field: 'roleId'
      });
    }
    return {
      data: await service.readResourcePackage(
        { resourceId: params(request).resourceId ?? '', revision },
        {
          actor: 'local-owner',
          action: 'manage',
          ...(rawRoleId === undefined ? {} : { roleId: rawRoleId })
        }
      )
    };
  });

  app.get('/api/credentials', async (request) => ({
    data: await service.listCredentials({
      includeRevoked: queryBoolean(request.query, 'includeRevoked')
    })
  }));
  app.post('/api/credentials', async (request, reply) => {
    const credential = await service.createCredential(
      bodyObject(request.body) as CredentialDraft
    );
    reply.code(201);
    return { data: credential };
  });
  app.get('/api/credentials/:credentialId', async (request) => ({
    data: await service.getCredential(params(request).credentialId ?? '')
  }));
  app.put('/api/credentials/:credentialId/secret', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedVersion', 'secret']);
    const version = body.expectedVersion;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new CatalogModuleError(
        'invalid_request',
        "'expectedVersion' must be a positive integer.",
        'invalid_input'
      );
    }
    return {
      data: await service.setCredentialSecret(
        params(request).credentialId ?? '',
        version,
        body.secret as string
      )
    };
  });
  app.post('/api/credentials/:credentialId/revoke', async (request) => {
    const body = bodyObject(request.body);
    checkKeys(body, ['expectedVersion']);
    const version = body.expectedVersion;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new CatalogModuleError(
        'invalid_request',
        "'expectedVersion' must be a positive integer.",
        'invalid_input'
      );
    }
    return {
      data: await service.revokeCredential(params(request).credentialId ?? '', version)
    };
  });
}

export function catalogErrorStatus(error: CatalogModuleError): number {
  return CATALOG_ERROR_STATUS[error.code] ?? 500;
}

export function sendCatalogError(reply: FastifyReply, error: CatalogModuleError): FastifyReply {
  return reply.code(catalogErrorStatus(error)).send({
    error: error.code,
    message: error.message,
    ...(error.reasonCode === undefined ? {} : { reasonCode: error.reasonCode }),
    ...(error.details === undefined ? {} : { details: error.details })
  });
}

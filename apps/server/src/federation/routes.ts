import { timingSafeEqual } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  getRequestAccessContext,
  remoteOrLocalBoundaryError
} from '../remote-access/index.js';
import { FederationError, type FederationCoordinator } from './hub.js';
import {
  FEDERATION_HOP_TOKEN_HEADER,
  sanitizeFederationAlias,
  sanitizeFederationLabel
} from './protocol.js';

const MAX_FEDERATION_TRANSFER_BYTES = 1024 * 1024 * 1024; // 1 GiB

const STATE_MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOCAL_STATE_MUTATION_PREFIXES = [
  '/api/roles',
  '/api/resources',
  '/api/runtime-configs',
  '/api/skills',
  '/api/agent-builder',
  '/api/memory-connections',
  '/api/credentials',
  '/api/runtimes',
  '/api/chats',
  '/api/task-space',
  '/api/cli'
] as const;

function normalizedPathname(rawUrl: string): string | null {
  try {
    return new URL(rawUrl, 'http://127.0.0.1').pathname.replace(/\/+/g, '/');
  } catch {
    return null;
  }
}

function isLocalStateMutation(request: FastifyRequest): boolean {
  if (!STATE_MUTATION_METHODS.has(request.method.toUpperCase())) return false;
  const pathname = normalizedPathname(request.url);
  if (pathname === null) return false;
  if (pathname === '/api/m' || pathname.startsWith('/api/m/')) return false;
  const matched = LOCAL_STATE_MUTATION_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
  if (!matched) return false;
  if (
    pathname.startsWith('/api/cli/') &&
    (pathname.endsWith('/presence') || pathname.endsWith('/heartbeat'))
  ) {
    return false;
  }
  return true;
}

function consumeFederatedHopToken(
  request: FastifyRequest,
  coordinator: FederationCoordinator
): boolean {
  const raw = request.headers[FEDERATION_HOP_TOKEN_HEADER];
  delete request.headers[FEDERATION_HOP_TOKEN_HEADER];
  const value = Array.isArray(raw) ? raw[0] ?? '' : raw ?? '';
  if (value === '') return false;
  const expected = coordinator.getInternalHopToken();
  const providedBuf = Buffer.from(value, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.byteLength !== expectedBuf.byteLength) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function setNoStore(reply: FastifyReply): void {
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
}

function assertFederationBoundary(request: FastifyRequest, reply: FastifyReply): boolean {
  setNoStore(reply);
  const boundary = remoteOrLocalBoundaryError(request);
  if (boundary !== null) {
    reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    return false;
  }
  return true;
}

function asPlainObject(
  value: unknown,
  reply: FastifyReply
): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    reply.code(400).send({
      error: 'invalid_request',
      message: 'Request body must be a JSON object.'
    });
    return undefined;
  }
  return value as Record<string, unknown>;
}

function checkAllowedKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
  reply: FastifyReply,
  label = 'Request'
): boolean {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      reply.code(400).send({
        error: 'invalid_request',
        message: `${label} contains unknown field '${key}'.`
      });
      return false;
    }
  }
  return true;
}

function requireNonEmptyString(
  value: unknown,
  field: string,
  reply: FastifyReply
): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') {
    reply.code(400).send({
      error: 'invalid_request',
      message: `'${field}' must be a non-empty string.`
    });
    return undefined;
  }
  return value.trim();
}

function optionalString(
  value: unknown,
  field: string,
  reply: FastifyReply
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string') {
    reply.code(400).send({
      error: 'invalid_request',
      message: `'${field}' must be a string.`
    });
    return { ok: false };
  }
  return { ok: true, value };
}

function optionalStringArray(
  value: unknown,
  field: string,
  reply: FastifyReply
): { readonly ok: true; readonly value: readonly string[] | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v.trim() === '')) {
    reply.code(400).send({
      error: 'invalid_request',
      message: `'${field}' must be an array of non-empty strings.`
    });
    return { ok: false };
  }
  return { ok: true, value: (value as string[]).map((v) => v.trim()) };
}

function sendFederationError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof FederationError) {
    return reply.code(error.statusCode).send({
      error: error.code,
      message: error.message,
      ...(error.details ?? {})
    });
  }
  throw error;
}

function headerSingle(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function parseConfirmRelayHeader(raw: string): boolean | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === '0' || trimmed === 'false') return false;
  if (trimmed === '1' || trimmed === 'true') return true;
  return undefined;
}

export function registerFederationRoutes(
  app: FastifyInstance,
  coordinator: FederationCoordinator
): void {
  app.addHook('onResponse', async (request, reply) => {
    if (reply.statusCode < 200 || reply.statusCode >= 400) return;
    if (!isLocalStateMutation(request)) return;
    coordinator.notifyLocalStateMutated();
  });

  app.get('/api/federation/status', { exposeHeadRoute: false }, async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    return { ok: true, data: coordinator.getStatus() };
  });

  app.get('/api/federation/panorama', { exposeHeadRoute: false }, async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const panorama = await coordinator.getPanorama();
    return { ok: true, data: panorama };
  });

  app.post('/api/federation/enrollments', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const body = asPlainObject(request.body ?? {}, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['labelHint', 'ttlSeconds'], reply)) return;

    const labelHint = optionalString(body.labelHint, 'labelHint', reply);
    if (!labelHint.ok) return;

    let ttlSeconds: number | undefined;
    if (body.ttlSeconds !== undefined) {
      if (typeof body.ttlSeconds !== 'number' || !Number.isInteger(body.ttlSeconds)) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'ttlSeconds' must be an integer."
        });
      }
      ttlSeconds = body.ttlSeconds;
    }

    try {
      const created = coordinator.createEnrollment({
        ...(labelHint.value === undefined ? {} : { labelHint: labelHint.value }),
        ...(ttlSeconds === undefined ? {} : { ttlSeconds })
      });
      reply.code(201);
      return { ok: true, data: created };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  app.post('/api/federation/enrollments/claim', async (request, reply) => {
    setNoStore(reply);
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (
      !checkAllowedKeys(
        body,
        ['enrollmentToken', 'machineId', 'label', 'hostname', 'platform', 'endpoints'],
        reply
      )
    ) {
      return;
    }

    const enrollmentToken = requireNonEmptyString(body.enrollmentToken, 'enrollmentToken', reply);
    if (enrollmentToken === undefined) return;
    const machineId = requireNonEmptyString(body.machineId, 'machineId', reply);
    if (machineId === undefined) return;

    const label = optionalString(body.label, 'label', reply);
    if (!label.ok) return;
    const hostname = optionalString(body.hostname, 'hostname', reply);
    if (!hostname.ok) return;
    const platform = optionalString(body.platform, 'platform', reply);
    if (!platform.ok) return;
    if (body.endpoints !== undefined && !Array.isArray(body.endpoints)) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'endpoints' must be an array."
      });
    }

    try {
      const claimed = coordinator.claimEnrollment({
        enrollmentToken,
        machineId,
        ...(label.value === undefined ? {} : { label: label.value }),
        ...(hostname.value === undefined ? {} : { hostname: hostname.value }),
        ...(platform.value === undefined ? {} : { platform: platform.value }),
        ...(body.endpoints === undefined ? {} : { endpoints: body.endpoints })
      });
      return { ok: true, data: claimed };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  app.post('/api/federation/uplink/connect', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['hubUrl', 'enrollmentToken', 'machineLabel'], reply)) return;

    const hubUrl = requireNonEmptyString(body.hubUrl, 'hubUrl', reply);
    if (hubUrl === undefined) return;
    const enrollmentToken = requireNonEmptyString(body.enrollmentToken, 'enrollmentToken', reply);
    if (enrollmentToken === undefined) return;
    const machineLabel = optionalString(body.machineLabel, 'machineLabel', reply);
    if (!machineLabel.ok) return;

    try {
      const status = await coordinator.connectUplink({
        hubUrl,
        enrollmentToken,
        ...(machineLabel.value === undefined ? {} : { machineLabel: machineLabel.value })
      });
      return { ok: true, data: status };
    } catch (error) {
      if (error instanceof FederationError) return sendFederationError(reply, error);
      const errWithStatus = error as { statusCode?: number; code?: string; message?: string };
      return reply.code(errWithStatus.statusCode ?? 502).send({
        error: errWithStatus.code ?? 'uplink_connect_failed',
        message: errWithStatus.message ?? 'Failed to connect uplink to Hub.'
      });
    }
  });

  app.delete('/api/federation/uplink', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    return { ok: true, data: coordinator.disconnectUplink() };
  });

  app.delete('/api/federation/machines/:machineId', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const machineId = requireNonEmptyString(
      (request.params as { machineId?: string }).machineId,
      'machineId',
      reply
    );
    if (machineId === undefined) return;
    try {
      const revoked = coordinator.revokeMachine(machineId);
      if (!revoked) {
        return reply.code(404).send({
          error: 'machine_not_found',
          message: 'Machine was not found or already revoked.'
        });
      }
      return { ok: true, data: { revoked: true, machineId } };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  app.patch('/api/federation/machines/:machineId', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
    const machineId = requireNonEmptyString(
      (request.params as { machineId?: string }).machineId,
      'machineId',
      reply
    );
    if (machineId === undefined) return;
    const body = asPlainObject(request.body ?? {}, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['label', 'alias'], reply)) return;
    if (body.label === undefined && body.alias === undefined) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "Provide 'label' and/or 'alias'."
      });
    }

    let label: string | undefined;
    if (body.label !== undefined) {
      if (typeof body.label !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'label' must be a string of 1..64 characters."
        });
      }
      const collapsed = body.label
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const sanitized = sanitizeFederationLabel(body.label);
      if (collapsed === '' || collapsed.length > 64 || sanitized === null) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'label' must be a string of 1..64 characters."
        });
      }
      label = sanitized;
    }

    let alias: string | null | undefined;
    if (body.alias !== undefined) {
      if (body.alias !== null && typeof body.alias !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'alias' must be a string or null."
        });
      }
      if (body.alias === null) {
        alias = null;
      } else {
        const collapsed = body.alias
          .replace(/[\u0000-\u001f\u007f]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (collapsed.length > 16) {
          return reply.code(400).send({
            error: 'invalid_request',
            message: "'alias' must be at most 16 characters."
          });
        }
        alias = collapsed === '' ? null : sanitizeFederationAlias(body.alias);
      }
    }

    try {
      const machine = await coordinator.updateMachineIdentity(
        machineId,
        {
          ...(label === undefined ? {} : { label }),
          ...(alias === undefined ? {} : { alias })
        },
        { allowUpstreamForward: !fromFederatedHop }
      );
      return { ok: true, data: { machine } };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  app.patch('/api/federation/traffic-limits', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (
      !checkAllowedKeys(body, ['softSingleLimitBytes', 'hardMonthlyLimitBytes'], reply)
    ) {
      return;
    }

    let softSingleLimitBytes: number | undefined;
    if (body.softSingleLimitBytes !== undefined) {
      if (
        typeof body.softSingleLimitBytes !== 'number' ||
        !Number.isSafeInteger(body.softSingleLimitBytes) ||
        body.softSingleLimitBytes < 0
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'softSingleLimitBytes' must be a non-negative integer."
        });
      }
      softSingleLimitBytes = body.softSingleLimitBytes;
    }

    let hardMonthlyLimitBytes: number | undefined;
    if (body.hardMonthlyLimitBytes !== undefined) {
      if (
        typeof body.hardMonthlyLimitBytes !== 'number' ||
        !Number.isSafeInteger(body.hardMonthlyLimitBytes) ||
        body.hardMonthlyLimitBytes < 0
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'hardMonthlyLimitBytes' must be a non-negative integer."
        });
      }
      hardMonthlyLimitBytes = body.hardMonthlyLimitBytes;
    }

    if (softSingleLimitBytes === undefined && hardMonthlyLimitBytes === undefined) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Provide softSingleLimitBytes and/or hardMonthlyLimitBytes.'
      });
    }

    const traffic = coordinator.updateTrafficLimits({
      ...(softSingleLimitBytes === undefined ? {} : { softSingleLimitBytes }),
      ...(hardMonthlyLimitBytes === undefined ? {} : { hardMonthlyLimitBytes })
    });
    return { ok: true, data: traffic };
  });

  app.post('/api/federation/outbox', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;

    const machineId = requireNonEmptyString(body.machineId, 'machineId', reply);
    if (machineId === undefined) return;
    const kind = body.kind;

    if (kind === 'chat_message') {
      if (!checkAllowedKeys(body, ['machineId', 'kind', 'chatId', 'text'], reply)) return;
      const chatId = requireNonEmptyString(body.chatId, 'chatId', reply);
      if (chatId === undefined) return;
      if (typeof body.text !== 'string' || body.text.trim() === '' || body.text.length > 100_000) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'text' must be a non-empty string."
        });
      }
      try {
        const item = await coordinator.enqueueOutbox(
          {
            machineId,
            kind: 'chat_message',
            chatId,
            text: body.text
          },
          { allowUpstreamForward: !fromFederatedHop }
        );
        reply.code(201);
        return { ok: true, data: { item } };
      } catch (error) {
        return sendFederationError(reply, error);
      }
    }

    if (kind === 'demand_create') {
      if (
        !checkAllowedKeys(
          body,
          ['machineId', 'kind', 'projectKey', 'title', 'summary'],
          reply
        )
      ) {
        return;
      }
      const projectKey = requireNonEmptyString(body.projectKey, 'projectKey', reply);
      if (projectKey === undefined) return;
      const title = requireNonEmptyString(body.title, 'title', reply);
      if (title === undefined) return;
      const summary = optionalString(body.summary, 'summary', reply);
      if (!summary.ok) return;

      try {
        const item = await coordinator.enqueueOutbox(
          {
            machineId,
            kind: 'demand_create',
            projectKey,
            title,
            summary: summary.value ?? ''
          },
          { allowUpstreamForward: !fromFederatedHop }
        );
        reply.code(201);
        return { ok: true, data: { item } };
      } catch (error) {
        return sendFederationError(reply, error);
      }
    }

    return reply.code(400).send({
      error: 'invalid_request',
      message: "'kind' must be 'chat_message' or 'demand_create'."
    });
  });

  app.get('/api/federation/outbox', { exposeHeadRoute: false }, async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (!checkAllowedKeys(query, ['machineId'], reply, 'Query')) return;
    const machineId = optionalString(query.machineId, 'machineId', reply);
    if (!machineId.ok) return;

    try {
      return {
        ok: true,
        data: {
          items: await coordinator.listOutbox(
            machineId.value !== undefined && machineId.value.trim() !== ''
              ? machineId.value.trim()
              : undefined,
            { allowUpstreamForward: !fromFederatedHop }
          )
        }
      };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  const handleCatalogSync = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<unknown> => {
    if (!assertFederationBoundary(request, reply)) return;
    const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['fromMachineId', 'toMachineId', 'skillIds', 'roleIds'], reply)) {
      return;
    }

    const fromMachineId = requireNonEmptyString(body.fromMachineId, 'fromMachineId', reply);
    if (fromMachineId === undefined) return;
    const toMachineId = requireNonEmptyString(body.toMachineId, 'toMachineId', reply);
    if (toMachineId === undefined) return;
    const skillIds = optionalStringArray(body.skillIds, 'skillIds', reply);
    if (!skillIds.ok) return;
    const roleIds = optionalStringArray(body.roleIds, 'roleIds', reply);
    if (!roleIds.ok) return;

    try {
      const result = await coordinator.syncCatalog({
        fromMachineId,
        toMachineId,
        ...(skillIds.value === undefined ? {} : { skillIds: skillIds.value }),
        ...(roleIds.value === undefined ? {} : { roleIds: roleIds.value }),
        allowUpstreamForward: !fromFederatedHop
      });
      return { ok: true, data: result };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  };

  app.post('/api/federation/catalog-sync', handleCatalogSync);
  app.post('/api/federation/catalog/sync', handleCatalogSync);

  app.post('/api/federation/catalog/distribute', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (
      !checkAllowedKeys(
        body,
        [
          'fromMachineId',
          'toMachineIds',
          'kind',
          'sourceId',
          'expectedFingerprint',
          'mode',
          'includeBoundSkills'
        ],
        reply
      )
    ) {
      return;
    }

    const fromMachineId = requireNonEmptyString(body.fromMachineId, 'fromMachineId', reply);
    if (fromMachineId === undefined) return;
    if (!Array.isArray(body.toMachineIds)) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'toMachineIds' must be an array of 1..50 unique machine IDs."
      });
    }
    if (body.toMachineIds.length < 1 || body.toMachineIds.length > 50) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'toMachineIds' must be an array of 1..50 unique machine IDs."
      });
    }
    const toMachineIds: string[] = [];
    for (const raw of body.toMachineIds as unknown[]) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'toMachineIds' entries must be non-empty strings."
        });
      }
      toMachineIds.push(raw.trim());
    }
    if (body.kind !== 'role' && body.kind !== 'skill') {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'kind' must be 'role' or 'skill'."
      });
    }
    const sourceId = requireNonEmptyString(body.sourceId, 'sourceId', reply);
    if (sourceId === undefined) return;
    let expectedFingerprint: string | undefined;
    if (body.expectedFingerprint !== undefined) {
      if (
        typeof body.expectedFingerprint !== 'string' ||
        body.expectedFingerprint.trim() === ''
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'expectedFingerprint' must be a non-empty string."
        });
      }
      expectedFingerprint = body.expectedFingerprint.trim();
    }
    if (body.mode !== 'create_only' && body.mode !== 'overwrite_confirmed') {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'mode' must be 'create_only' or 'overwrite_confirmed'."
      });
    }
    let includeBoundSkills: boolean | undefined;
    if (body.includeBoundSkills !== undefined) {
      if (typeof body.includeBoundSkills !== 'boolean') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'includeBoundSkills' must be a boolean."
        });
      }
      includeBoundSkills = body.includeBoundSkills;
    }

    try {
      const result = await coordinator.distributeCatalog({
        fromMachineId,
        toMachineIds,
        kind: body.kind,
        sourceId,
        ...(expectedFingerprint === undefined ? {} : { expectedFingerprint }),
        mode: body.mode,
        ...(includeBoundSkills === undefined ? {} : { includeBoundSkills }),
        allowUpstreamForward: !fromFederatedHop
      });
      return { ok: true, data: result };
    } catch (error) {
      return sendFederationError(reply, error);
    }
  });

  app.get('/api/federation/transfers', { exposeHeadRoute: false }, async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (!checkAllowedKeys(query, ['limit'], reply, 'Query')) return;
    let limit: number | undefined;
    if (query.limit !== undefined) {
      if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit)) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'limit' must be a positive integer."
        });
      }
      limit = Number(query.limit);
    }
    return {
      ok: true,
      data: {
        items: coordinator.listTransfers(limit)
      }
    };
  });

  // Register stream-capable transfer routes directly on `app` (avoiding `app.register`,
  // which flips Fastify `started=true` before callers attach test hooks) and pass explicit
  // `bodyLimit` per route for up to 1 GiB streams without disturbing chat upload limits.
  if (!app.hasContentTypeParser('application/octet-stream')) {
    app.addContentTypeParser(
      'application/octet-stream',
      (_request, payload, done) => done(null, payload)
    );
  }

  app.post(
    '/api/federation/transfers',
    { bodyLimit: MAX_FEDERATION_TRANSFER_BYTES },
    async (request, reply) => {
      if (!assertFederationBoundary(request, reply)) return;
      const fromFederatedHop = consumeFederatedHopToken(request, coordinator);
      const contentType = headerSingle(request.headers['content-type'])
        .toLowerCase()
        .split(';', 1)[0]!
        .trim();

      if (contentType === 'application/octet-stream') {
        const query = (request.query ?? {}) as Record<string, unknown>;
        if (!checkAllowedKeys(query, ['toMachineId'], reply, 'Query')) return;
        const toMachineId = requireNonEmptyString(
          query.toMachineId ?? headerSingle(request.headers['x-to-machine-id']),
          'toMachineId',
          reply
        );
        if (toMachineId === undefined) return;

        const rawFilename = headerSingle(request.headers['x-filename']);
        if (rawFilename.trim() === '') {
          return reply.code(400).send({
            error: 'invalid_filename',
            message: "'X-Filename' header is required."
          });
        }
        const confirmRelay = parseConfirmRelayHeader(headerSingle(request.headers['x-confirm-relay']));
        if (confirmRelay === undefined) {
          return reply.code(400).send({
            error: 'invalid_request',
            message: "'X-Confirm-Relay' must be '1' or '0'."
          });
        }

        const rawBody = request.body as AsyncIterable<Uint8Array> | undefined;
        if (rawBody === undefined || typeof rawBody[Symbol.asyncIterator] !== 'function') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: 'Binary upload body must be an octet stream.'
          });
        }

        const rawContentLength = headerSingle(request.headers['content-length']);
        const contentLength =
          /^\d+$/.test(rawContentLength.trim()) ? Number(rawContentLength.trim()) : undefined;

        const authCtx = getRequestAccessContext(request);
        const authMode =
          authCtx?.authMode === 'paired_device' ? 'paired_device' : 'local_loopback';
        const senderLabel =
          authCtx?.authMode === 'paired_device'
            ? authCtx.deviceLabel ?? 'Remote Browser'
            : coordinator.getStatus().self.label;

        try {
          const transfer = await coordinator.transferFromBrowserStream({
            toMachineId,
            rawFilenameHeader: rawFilename,
            confirmRelay,
            ...(contentLength === undefined ? {} : { contentLength }),
            authMode,
            senderLabel,
            stream: rawBody
          });
          reply.code(201);
          return { ok: true, data: { transfer } };
        } catch (error) {
          return sendFederationError(reply, error);
        }
      }

      const body = asPlainObject(request.body, reply);
      if (body === undefined) return;
      if (
        !checkAllowedKeys(
          body,
          ['fromMachineId', 'toMachineId', 'sourceChatId', 'sourcePath', 'confirmRelay'],
          reply
        )
      ) {
        return;
      }
      const fromMachineId = requireNonEmptyString(body.fromMachineId, 'fromMachineId', reply);
      if (fromMachineId === undefined) return;
      const toMachineId = requireNonEmptyString(body.toMachineId, 'toMachineId', reply);
      if (toMachineId === undefined) return;
      const sourceChatId = optionalString(body.sourceChatId, 'sourceChatId', reply);
      if (!sourceChatId.ok) return;
      const sourcePath = requireNonEmptyString(body.sourcePath, 'sourcePath', reply);
      if (sourcePath === undefined) return;

      let confirmRelay = false;
      if (body.confirmRelay !== undefined) {
        if (typeof body.confirmRelay !== 'boolean') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: "'confirmRelay' must be a boolean."
          });
        }
        confirmRelay = body.confirmRelay;
      }

      try {
        const transfer = await coordinator.transferFromMachine({
          fromMachineId,
          toMachineId,
          ...(sourceChatId.value !== undefined && sourceChatId.value.trim() !== ''
            ? { sourceChatId: sourceChatId.value.trim() }
            : {}),
          sourcePath,
          confirmRelay,
          allowUpstreamForward: !fromFederatedHop
        });
        reply.code(201);
        return { ok: true, data: { transfer } };
      } catch (error) {
        return sendFederationError(reply, error);
      }
    }
  );

  app.put(
    '/api/federation/p2p-receive',
    { bodyLimit: MAX_FEDERATION_TRANSFER_BYTES },
    async (request, reply) => {
      setNoStore(reply);
      const rawTicket = headerSingle(request.headers['x-sidera-p2p-ticket']);
      const verified = coordinator.verifyIncomingP2PTicket(rawTicket, true);
      if (!verified.ok) {
        return reply.code(verified.statusCode).send({
          error: verified.error,
          message: verified.message
        });
      }

      const contentType = headerSingle(request.headers['content-type'])
        .toLowerCase()
        .split(';', 1)[0]!
        .trim();
      if (contentType !== 'application/octet-stream') {
        return reply.code(415).send({
          error: 'octet_stream_required',
          message: 'P2P receive requires application/octet-stream.'
        });
      }

      const rawBody = request.body as AsyncIterable<Uint8Array> | undefined;
      if (rawBody === undefined || typeof rawBody[Symbol.asyncIterator] !== 'function') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: 'P2P receive body must be an octet stream.'
        });
      }

      const rawFromLabel = headerSingle(request.headers['x-from-label']);
      let fromLabel: string | undefined;
      if (rawFromLabel !== '') {
        try {
          fromLabel = decodeURIComponent(rawFromLabel);
        } catch {
          fromLabel = rawFromLabel;
        }
      }

      const outcome = await coordinator.receiveP2PFile({
        ticket: verified.payload,
        ...(fromLabel === undefined ? {} : { fromLabel }),
        stream: rawBody
      });
      if (!outcome.ok) {
        return reply.code(outcome.statusCode).send({
          error: outcome.error,
          message: outcome.message
        });
      }
      return {
        ok: true,
        data: {
          savedPath: outcome.savedPath,
          sizeBytes: outcome.sizeBytes,
          sha256: outcome.sha256
        }
      };
    }
  );

  app.get('/api/federation/p2p-ping', { exposeHeadRoute: false }, async (request, reply) => {
    setNoStore(reply);
    const rawTicket = headerSingle(request.headers['x-sidera-p2p-ticket']);
    const verified = coordinator.verifyIncomingP2PTicket(rawTicket, false);
    if (!verified.ok) {
      return reply.code(verified.statusCode).send({
        error: verified.error,
        message: verified.message
      });
    }
    return {
      ok: true,
      data: {
        machineId: verified.payload.toMachineId,
        transferId: verified.payload.transferId
      }
    };
  });

  app.get('/api/federation/tunnel', { exposeHeadRoute: false }, async (_request, reply) => {
    setNoStore(reply);
    return reply.code(426).send({
      error: 'upgrade_required',
      message: 'Federation tunnel requires Upgrade: sidera-federation/1.'
    });
  });

  app.all('/api/m/:machineId/*', async (request, reply) => {
    if (!assertFederationBoundary(request, reply)) return;
    const params = request.params as { machineId?: string; '*'?: string };
    const machineId = requireNonEmptyString(params.machineId, 'machineId', reply);
    if (machineId === undefined) return;
    const wildcard = params['*'] ?? '';
    return coordinator.proxyMachineRequest(request, reply, machineId, wildcard);
  });
}

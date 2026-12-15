import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  DEVICE_SESSION_TTL_SECONDS,
  LOCAL_OWNER_REQUIRED_ERROR,
  MAX_PAIRING_TTL_SECONDS,
  MIN_PAIRING_TTL_SECONDS,
  buildSessionCookie,
  isHttpsRequest,
  remoteOrLocalBoundaryError,
  type RemoteAccessManager
} from './manager.js';

function sendNoStore(reply: FastifyReply): void {
  reply.header('cache-control', 'no-store');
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
  reply: FastifyReply
): boolean {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      reply.code(400).send({
        error: 'invalid_request',
        message: `Request contains unknown field '${key}'.`
      });
      return false;
    }
  }
  return true;
}

export function registerRemoteAccessRoutes(
  app: FastifyInstance,
  manager: RemoteAccessManager
): void {
  app.get('/api/remote/status', { exposeHeadRoute: false }, async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    return { ok: true, data: manager.getStatusData(ctx) };
  });

  app.patch('/api/remote/settings', async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    if (ctx.authMode !== 'local_loopback') {
      const boundary = remoteOrLocalBoundaryError(request);
      if (boundary !== null) {
        return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
      }
      return reply.code(403).send(LOCAL_OWNER_REQUIRED_ERROR);
    }

    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['remoteEnabled', 'keepAwakeEnabled', 'machineLabel'], reply)) {
      return;
    }

    let remoteEnabled: boolean | undefined;
    if (body.remoteEnabled !== undefined) {
      if (typeof body.remoteEnabled !== 'boolean') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'remoteEnabled' must be a boolean."
        });
      }
      remoteEnabled = body.remoteEnabled;
    }

    let keepAwakeEnabled: boolean | undefined;
    if (body.keepAwakeEnabled !== undefined) {
      if (typeof body.keepAwakeEnabled !== 'boolean') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'keepAwakeEnabled' must be a boolean."
        });
      }
      keepAwakeEnabled = body.keepAwakeEnabled;
    }

    let machineLabel: string | undefined;
    if (body.machineLabel !== undefined) {
      if (typeof body.machineLabel !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'machineLabel' must be a non-empty string of at most 80 characters."
        });
      }
      const trimmed = body.machineLabel.trim();
      if (trimmed.length === 0 || trimmed.length > 80 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'machineLabel' must be a non-empty string of at most 80 characters."
        });
      }
      machineLabel = trimmed;
    }

    manager.updateSettings({
      ...(remoteEnabled === undefined ? {} : { remoteEnabled }),
      ...(keepAwakeEnabled === undefined ? {} : { keepAwakeEnabled }),
      ...(machineLabel === undefined ? {} : { machineLabel })
    });

    return { ok: true, data: manager.getStatusData(ctx) };
  });

  app.post('/api/remote/pairings', async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    if (ctx.authMode !== 'local_loopback') {
      const boundary = remoteOrLocalBoundaryError(request);
      if (boundary !== null) {
        return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
      }
      return reply.code(403).send(LOCAL_OWNER_REQUIRED_ERROR);
    }

    const body = asPlainObject(request.body ?? {}, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['label', 'ttlSeconds'], reply)) return;

    let label: string | undefined;
    if (body.label !== undefined) {
      if (typeof body.label !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'label' must be a string."
        });
      }
      label = body.label;
    }

    let ttlSeconds: number | undefined;
    if (body.ttlSeconds !== undefined) {
      if (
        typeof body.ttlSeconds !== 'number' ||
        !Number.isInteger(body.ttlSeconds) ||
        body.ttlSeconds < MIN_PAIRING_TTL_SECONDS ||
        body.ttlSeconds > MAX_PAIRING_TTL_SECONDS
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: `'ttlSeconds' must be an integer between ${MIN_PAIRING_TTL_SECONDS} and ${MAX_PAIRING_TTL_SECONDS}.`
        });
      }
      ttlSeconds = body.ttlSeconds;
    }

    const created = manager.createPairing({
      ...(label === undefined ? {} : { label }),
      ...(ttlSeconds === undefined ? {} : { ttlSeconds })
    });
    reply.code(201);
    return { ok: true, data: created };
  });

  app.post('/api/remote/pairings/claim', async (request, reply) => {
    sendNoStore(reply);
    if (!manager.isRemoteEnabled()) {
      return reply.code(403).send({
        error: 'remote_access_disabled',
        message: '宿主机尚未开启远程访问。'
      });
    }
    if (manager.isPairingRateLimited(request)) {
      return reply.code(429).send({
        error: 'pairing_rate_limited',
        message: '配对尝试过于频繁，请稍后再试。'
      });
    }

    const body = asPlainObject(request.body, reply);
    if (body === undefined) return;
    if (!checkAllowedKeys(body, ['token', 'code', 'deviceLabel'], reply)) return;

    if (body.token !== undefined && typeof body.token !== 'string') {
      return reply.code(400).send({ error: 'invalid_request', message: "'token' must be a string." });
    }
    if (body.code !== undefined && typeof body.code !== 'string') {
      return reply.code(400).send({ error: 'invalid_request', message: "'code' must be a string." });
    }
    if (body.deviceLabel !== undefined && typeof body.deviceLabel !== 'string') {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'deviceLabel' must be a string."
      });
    }

    const hasToken = typeof body.token === 'string' && body.token.trim() !== '';
    const hasCode = typeof body.code === 'string' && body.code.trim() !== '';
    if (hasToken === hasCode) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "Provide exactly one of 'token' or 'code'."
      });
    }

    const outcome = manager.claimPairing(request, {
      ...(hasToken ? { token: body.token as string } : { code: body.code as string }),
      ...(body.deviceLabel === undefined ? {} : { deviceLabel: body.deviceLabel })
    });
    if (!outcome.ok) {
      return reply.code(outcome.statusCode).send({
        error: outcome.error,
        message: outcome.message
      });
    }

    reply.header(
      'set-cookie',
      buildSessionCookie(outcome.sessionToken, DEVICE_SESSION_TTL_SECONDS, isHttpsRequest(request))
    );
    return {
      ok: true,
      data: {
        deviceId: outcome.device.deviceId,
        label: outcome.device.label,
        expiresAt: outcome.device.expiresAt,
        machineId: outcome.machineId,
        machineLabel: outcome.machineLabel
      }
    };
  });

  app.get('/api/remote/devices', { exposeHeadRoute: false }, async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    const boundary = remoteOrLocalBoundaryError(request);
    if (boundary !== null) {
      return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    }
    const items = manager.listDevices().map((device) => ({
      deviceId: device.deviceId,
      label: device.label,
      userAgentSummary: device.userAgentSummary,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      expiresAt: device.expiresAt,
      current: ctx.authMode === 'paired_device' && ctx.deviceId === device.deviceId
    }));
    return { ok: true, data: { items } };
  });

  app.delete('/api/remote/devices/:deviceId', async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    const boundary = remoteOrLocalBoundaryError(request);
    if (boundary !== null) {
      return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    }
    const deviceId = String((request.params as { deviceId?: string }).deviceId ?? '').trim();
    if (deviceId === '') {
      return reply.code(400).send({
        error: 'invalid_request',
        message: "'deviceId' is required."
      });
    }
    if (ctx.authMode === 'paired_device' && ctx.deviceId !== deviceId) {
      return reply.code(403).send(LOCAL_OWNER_REQUIRED_ERROR);
    }

    const found = manager.revokeDevice(deviceId);
    if (!found) {
      return reply.code(404).send({
        error: 'device_not_found',
        message: '未找到指定的远程设备。'
      });
    }

    if (ctx.authMode === 'paired_device' && ctx.deviceId === deviceId) {
      reply.header('set-cookie', buildSessionCookie('', 0, isHttpsRequest(request)));
    }
    return { ok: true, data: { revoked: true, deviceId } };
  });

  app.post('/api/remote/logout', async (request, reply) => {
    sendNoStore(reply);
    const ctx = manager.classifyRequest(request);
    const boundary = remoteOrLocalBoundaryError(request);
    if (boundary !== null) {
      return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    }
    if (request.body !== undefined) {
      const body = asPlainObject(request.body, reply);
      if (body === undefined) return;
      if (!checkAllowedKeys(body, [], reply)) return;
    }
    if (ctx.authMode === 'paired_device' && ctx.deviceId !== null) {
      manager.revokeDevice(ctx.deviceId);
    }
    reply.header('set-cookie', buildSessionCookie('', 0, isHttpsRequest(request)));
    return { ok: true, data: { loggedOut: true } };
  });
}

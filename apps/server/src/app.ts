import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { SideraComposition } from './composition.js';
import { isFederationHostActionPath } from './shared/federation-ports.js';
import { HttpError } from './shared/http-errors.js';

export interface BuildSideraAppOptions {
  readonly composition: SideraComposition;
  readonly webDistDir?: string;
}

export interface BuiltSideraApp {
  readonly app: FastifyInstance;
  readonly staticEnabled: boolean;
}

const UNAUTHENTICATED_REMOTE_ALLOWED = new Set<string>([
  'GET /api/remote/status',
  'POST /api/remote/pairings/claim',
  'POST /api/peer-transfer/join/consume',
  'GET /api/peer-transfer/join/probe'
]);

function normalizeUrlPath(rawUrl: string | undefined): string {
  const raw = rawUrl ?? '/';
  const queryIndex = raw.indexOf('?');
  const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  return pathname.length === 0 ? '/' : pathname;
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function isHostMutatingAdminRoute(method: string, pathname: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'PATCH' && /^\/api\/remote\/settings\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/remote\/pairings\/?$/.test(pathname)) return true;
  if (upperMethod === 'DELETE' && /^\/api\/remote\/devices\/[^/]+\/?$/.test(pathname)) return true;
  if (
    upperMethod === 'PUT' &&
    /^\/api\/runtimes\/[^/]+\/binary-path\/?$/.test(pathname)
  ) {
    return true;
  }
  if (
    (upperMethod === 'PUT' || upperMethod === 'DELETE') &&
    /^\/api\/connections\/secrets\/[^/]+\/?$/.test(pathname)
  ) {
    return true;
  }
  if (upperMethod === 'POST' && /^\/api\/connections\/mcps\/?$/.test(pathname)) return true;
  if (
    (upperMethod === 'PUT' || upperMethod === 'DELETE') &&
    /^\/api\/connections\/mcps\/[^/]+\/?$/.test(pathname)
  ) {
    return true;
  }
  if (upperMethod === 'POST' && /^\/api\/skills-host\/import\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/skills\/[^/]+\/update\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/skills\/updates\/batch\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/runtimes\/update-jobs\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/chats\/[^/]+\/shell\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/system\/pick-path\/?$/.test(pathname)) return true;
  if (upperMethod === 'POST' && /^\/api\/workspace\/open-local\/?$/.test(pathname)) return true;
  if (
    /^\/api\/chats\/[^/]+\/terminals(?:\/|$)/.test(pathname) ||
    /^\/api\/workspace-terminals(?:\/|$)/.test(pathname)
  ) {
    return true;
  }
  if (
    upperMethod === 'PATCH' &&
    /^\/api\/federation\/machines\/[^/]+\/?$/.test(pathname)
  ) {
    return true;
  }
  if (
    upperMethod === 'DELETE' &&
    /^\/api\/federation\/machines\/[^/]+\/?$/.test(pathname)
  ) {
    return true;
  }
  if (
    upperMethod === 'POST' &&
    /^\/api\/federation\/catalog\/distribute\/?$/.test(pathname)
  ) {
    return true;
  }
  if (
    upperMethod === 'POST' &&
    /^\/api\/peer-transfer\/join\/(?:create-code|accept-code|ssh|ssh-offer)\/?$/.test(pathname)
  ) {
    return true;
  }
  return false;
}

function mapError(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (error instanceof HttpError) {
    return { status: error.statusCode, code: error.code, message: error.message };
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as {
      readonly name?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly statusCode?: unknown;
    };
    const message =
      typeof record.message === 'string' && record.message.length > 0
        ? record.message
        : 'Internal server error';
    const name = typeof record.name === 'string' ? record.name : '';
    const code = typeof record.code === 'string' ? record.code : undefined;
    switch (name) {
      case 'AgentValidationError':
      case 'OrchestrationValidationError':
        return { status: 400, code: code ?? 'validation_error', message };
      case 'AgentNotFoundError':
      case 'OrchestrationNotFoundError':
      case 'RuntimeNotFoundError':
        return { status: 404, code: code ?? 'not_found', message };
      case 'AgentCapabilityConflictError':
      case 'OrchestrationConflictError':
      case 'OrchestrationLeaseFencedError':
        return { status: 409, code: code ?? 'conflict', message };
      case 'AgentError':
        return {
          status: code === 'turn_active' ? 409 : 400,
          code: code ?? 'agent_error',
          message
        };
      case 'OrchestrationAuthorityError':
        return { status: 403, code: code ?? 'authority_denied', message };
      case 'OrchestrationWorktreeError':
        return { status: 409, code: code ?? 'worktree_error', message };
      case 'RuntimeUnsupportedOptionError':
      case 'RuntimeMountError':
      case 'RuntimeValidationError':
        return { status: 400, code: code ?? 'runtime_error', message };
      default:
        break;
    }
    if (
      typeof record.statusCode === 'number' &&
      record.statusCode >= 400 &&
      record.statusCode < 600
    ) {
      return {
        status: record.statusCode,
        code: code ?? 'request_error',
        message
      };
    }
  }
  return {
    status: 500,
    code: 'internal_error',
    message: error instanceof Error ? error.message : 'Internal server error'
  };
}

export async function buildSideraApp(
  options: BuildSideraAppOptions
): Promise<BuiltSideraApp> {
  const { composition } = options;
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 * 1024 });
  app.addContentTypeParser('application/x-sidera-stream', (_request, payload, done) => {
    done(null, payload);
  });

  app.addHook('onRequest', async (request, reply) => {
    const context = composition.modules.remoteAccess.classifyRequest(request);
    request.accessContext = context;
    const pathname = normalizeUrlPath(request.raw.url);
    if (!isApiPath(pathname)) return;
    const federationPeer = composition.modules.federation.authenticatePeerRequest(request);
    if (
      !federationPeer &&
      (/^\/api\/federation\/peer\//.test(pathname) ||
        /^\/api\/peer-transfer\/peer\//.test(pathname))
    ) {
      return reply.code(401).send({
        error: 'peer_auth_required',
        message: 'A valid federation peer token is required for peer protocol routes'
      });
    }
    if (federationPeer) {
      if (isFederationHostActionPath(pathname)) {
        return reply.code(403).send({
          error: 'federation_host_action_forbidden',
          message: 'Host-management actions cannot be invoked across machines'
        });
      }
      return;
    }
    if (
      /^\/api\/chats\/[^/]+\/terminals(?:\/|$)/.test(pathname) ||
      /^\/api\/workspace-terminals(?:\/|$)/.test(pathname)
    ) {
      if (context.authMode !== 'local_loopback') {
        return reply.code(403).send({
          error: 'local_owner_required',
          message: 'Interactive workspace terminals require local loopback human access'
        });
      }
      return;
    }
    if (pathname === '/api/cli' || pathname.startsWith('/api/cli/')) {
      if (context.authMode !== 'local_loopback') {
        return reply.code(403).send({
          error: 'local_owner_required',
          message: 'The internal CLI API requires local loopback access'
        });
      }
      const rawHeader = request.headers['x-sidera-cli-token'];
      const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      if (typeof headerToken !== 'string' || headerToken.length === 0) {
        return reply.code(401).send({
          error: 'cli_token_required',
          message: 'The x-sidera-cli-token header is required for /api/cli routes'
        });
      }
      if (headerToken !== composition.cliToken) {
        return reply.code(401).send({
          error: 'cli_token_invalid',
          message: 'The x-sidera-cli-token header is invalid'
        });
      }
      return;
    }
    if (context.authMode === 'local_loopback') return;
    const method = request.method.toUpperCase();
    if (context.authMode === 'unauthenticated') {
      if (UNAUTHENTICATED_REMOTE_ALLOWED.has(`${method} ${pathname}`)) return;
      if (!composition.modules.remoteAccess.getRemoteEnabled()) {
        return reply
          .code(403)
          .send({ error: 'remote_access_disabled', message: 'Remote access is disabled' });
      }
      return reply.code(401).send({
        error: 'remote_auth_required',
        message: 'Remote session authentication is required'
      });
    }
    if (isHostMutatingAdminRoute(method, pathname)) {
      return reply.code(403).send({
        error: 'local_owner_required',
        message: 'This host-management action requires local loopback access'
      });
    }
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    const contentType = reply.getHeader('content-type');
    if (
      typeof contentType === 'string' &&
      contentType.toLowerCase().includes('application/json')
    ) {
      reply.header('cache-control', 'no-store');
    }
    return payload;
  });

  app.setErrorHandler((error, _request, reply) => {
    const mapped = mapError(error);
    if (reply.sent) return;
    reply.code(mapped.status).send({ error: mapped.code, message: mapped.message });
  });

  app.get('/api/health', async () => ({
    ok: true,
    version: '0.2.0',
    defaultWorkspaceCwd: composition.defaultWorkspaceCwd
  }));

  composition.modules.remoteAccess.register(app);
  composition.modules.runtimes.register(app);
  composition.modules.roles.register(app);
  composition.modules.skills.register(app);
  composition.modules.connections.register(app);
  composition.modules.chats.register(app);
  composition.modules.taskSpace.register(app);
  composition.modules.shares.register(app);
  composition.modules.workspaceDrawer.register(app);
  composition.modules.workspaceTerminal.register(app);
  composition.modules.federation.register(app);
  composition.modules.peerTransfer.register(app);
  composition.modules.federation.attachUpgrade(app.server);

  let staticEnabled = false;
  if (options.webDistDir !== undefined) {
    const webDist = path.resolve(options.webDistDir);
    try {
      staticEnabled =
        fs.existsSync(webDist) &&
        fs.statSync(webDist).isDirectory() &&
        fs.existsSync(path.join(webDist, 'index.html'));
    } catch {
      staticEnabled = false;
    }
    if (staticEnabled) {
      await app.register(fastifyStatic, {
        root: webDist,
        prefix: '/',
        index: ['index.html'],
        cacheControl: false
      });
    }
  }

  app.setNotFoundHandler(async (request, reply) => {
    const pathname = normalizeUrlPath(request.raw.url);
    if (request.method === 'GET' && !isApiPath(pathname) && staticEnabled) {
      return reply.type('text/html; charset=utf-8').sendFile('index.html');
    }
    return reply.code(404).send({
      error: 'not_found',
      message: `Route not found: ${request.method} ${pathname}`
    });
  });

  return { app, staticEnabled };
}

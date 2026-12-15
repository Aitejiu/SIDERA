import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { ChatModule } from '@sidera/chat';

import {
  HOST_GUI_LOCAL_ONLY_ERROR,
  getRequestAccessContext,
  remoteOrLocalBoundaryError
} from '../remote-access/index.js';
import {
  LocalAppError,
  defaultLocalAppExecutor,
  discoverLocalApps,
  openLocalTarget,
  type DiscoverLocalAppsOptions,
  type LocalAppExecutor
} from '../local-apps.js';
import {
  WorkspaceInspectorError,
  browseWorkspaceDirectories,
  createWorkspaceAuthorizedRoots,
  inspectChatWorkspace,
  inspectWorkspaceFileDiff,
  inspectWorkspaceFilePreview,
  readAuthorizedDirectoryTree,
  readChatWorkspaceTree,
  resolveChatAuthorizedTarget,
  verifyResolvedChatTargetIdentity
} from '../workspace-inspector.js';
import {
  defaultSystemPathPicker,
  SystemPathPickerError,
  type SystemPathPicker
} from '../system-path-picker.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface RegisterChatWorkspaceRoutesOptions {
  readonly projectRoots?: readonly string[];
  readonly defaultWorkspaceDirectory?: string;
  readonly workspaceRoots?: WorkspaceRootRegistry;
  readonly systemPathPicker?: SystemPathPicker;
  readonly discoverLocalAppsOptions?: DiscoverLocalAppsOptions;
  readonly localAppExecutor?: LocalAppExecutor;
}

function assertLoopbackBoundary(request: FastifyRequest, reply: FastifyReply): boolean {
  const boundary = remoteOrLocalBoundaryError(request);
  if (boundary !== null) {
    reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    return false;
  }
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
  return true;
}

function beginWorkspaceRequest(request: FastifyRequest, reply: FastifyReply): string | null {
  if (!assertLoopbackBoundary(request, reply)) return null;

  const chatId = (request.params as { chatId?: unknown }).chatId;
  if (typeof chatId !== 'string' || !UUID.test(chatId)) {
    reply.code(400).send({
      error: 'invalid_request',
      message: "'chatId' must be a UUID."
    });
    return null;
  }

  return chatId;
}

export function registerChatWorkspaceRoutes(
  app: FastifyInstance,
  chat: ChatModule,
  options: RegisterChatWorkspaceRoutesOptions = {}
): void {
  const staticAuthorizedRoots =
    options.workspaceRoots === undefined
      ? createWorkspaceAuthorizedRoots({
          projectRoots: options.projectRoots,
          defaultWorkspaceDirectory: options.defaultWorkspaceDirectory
        })
      : undefined;
  const authorizedRootsNow = () =>
    options.workspaceRoots?.getAuthorizedRoots() ?? staticAuthorizedRoots!;
  const systemPathPicker = options.systemPathPicker ?? defaultSystemPathPicker;

  app.get(
    '/api/workspace-directories',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertLoopbackBoundary(request, reply)) return;

      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'path') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Query contains unknown parameter '${key}'.`
          });
        }
      }
      if (query.path !== undefined && typeof query.path !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'path' must be a string."
        });
      }

      try {
        return {
          data: await browseWorkspaceDirectories(query.path, authorizedRootsNow())
        };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.post(
    '/api/system/pick-path',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertLoopbackBoundary(request, reply)) return;
      if (getRequestAccessContext(request)?.authMode === 'paired_device') {
        return reply.code(403).send(HOST_GUI_LOCAL_ONLY_ERROR);
      }
      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: 'Request body must be a JSON object.'
        });
      }
      const record = body as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (
          key !== 'mode' &&
          key !== 'prompt' &&
          key !== 'defaultPath' &&
          key !== 'authorizeWorkspace'
        ) {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Request contains unknown field '${key}'.`
          });
        }
      }
      if (record.mode !== 'directory' && record.mode !== 'file') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'mode' must be 'directory' or 'file'."
        });
      }
      if (record.prompt !== undefined) {
        if (typeof record.prompt !== 'string' || record.prompt.length > 120) {
          return reply.code(400).send({
            error: 'invalid_request',
            message: "'prompt' must be a string of at most 120 characters."
          });
        }
      }
      if (record.defaultPath !== undefined) {
        if (
          typeof record.defaultPath !== 'string' ||
          (record.defaultPath.trim() !== '' && !record.defaultPath.startsWith('/'))
        ) {
          return reply.code(400).send({
            error: 'invalid_request',
            message: "'defaultPath' must be an absolute path string."
          });
        }
      }
      if (
        record.authorizeWorkspace !== undefined &&
        typeof record.authorizeWorkspace !== 'boolean'
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'authorizeWorkspace' must be a boolean."
        });
      }
      try {
        const outcome = await systemPathPicker({
          mode: record.mode,
          ...(record.prompt === undefined ? {} : { prompt: record.prompt as string }),
          ...(record.defaultPath === undefined
            ? {}
            : { defaultPath: record.defaultPath as string })
        });
        if (outcome.cancelled || outcome.path === null) {
          return { data: { cancelled: true, path: null, authorized: false } };
        }
        const resolvedPath = (() => {
          try {
            return realpathSync(outcome.path);
          } catch {
            return path.resolve(outcome.path);
          }
        })();
        const authorizeWorkspace =
          record.mode === 'directory' && record.authorizeWorkspace !== false;
        const authorized =
          authorizeWorkspace && options.workspaceRoots !== undefined
            ? options.workspaceRoots.authorizePickedDirectory(outcome.path)
            : false;
        return {
          data: {
            cancelled: false,
            path: resolvedPath,
            authorized
          }
        };
      } catch (error) {
        if (error instanceof SystemPathPickerError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.get(
    '/api/local-apps',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertLoopbackBoundary(request, reply)) return;
      const query = (request.query ?? {}) as Record<string, unknown>;
      if (Object.keys(query).length > 0) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: 'Local apps discovery does not accept query parameters.'
        });
      }
      if (getRequestAccessContext(request)?.authMode === 'paired_device') {
        return { data: { apps: [] } };
      }
      return {
        data: {
          apps: discoverLocalApps(options.discoverLocalAppsOptions)
        }
      };
    }
  );

  app.get(
    '/api/chats/:chatId/workspace',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const chatId = beginWorkspaceRequest(request, reply);
      if (chatId === null) return;

      const query = (request.query ?? {}) as Record<string, unknown>;
      if (Object.keys(query).length > 0) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: 'Workspace summary does not accept query parameters.'
        });
      }

      return {
        data: await inspectChatWorkspace(chat.service, chatId, authorizedRootsNow())
      };
    }
  );

  app.get(
    '/api/workspace-tree',
    { exposeHeadRoute: false },
    async (request, reply) => {
      if (!assertLoopbackBoundary(request, reply)) return;
      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'directory' && key !== 'path') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Query contains unknown parameter '${key}'.`
          });
        }
      }
      if (typeof query.directory !== 'string' || query.directory.trim() === '') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'directory' must be a non-empty string."
        });
      }
      if (query.path !== undefined && typeof query.path !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'path' must be a string."
        });
      }
      try {
        return {
          data: await readAuthorizedDirectoryTree(
            query.directory,
            (query.path ?? '') as string,
            authorizedRootsNow(),
            { requireAuthorizedRoot: true }
          )
        };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.get(
    '/api/chats/:chatId/workspace/tree',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const chatId = beginWorkspaceRequest(request, reply);
      if (chatId === null) return;

      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'path') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Query contains unknown parameter '${key}'.`
          });
        }
      }
      if (query.path !== undefined && typeof query.path !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'path' must be a string."
        });
      }

      const rawPath = query.path ?? '';
      try {
        return {
          data: await readChatWorkspaceTree(chat.service, chatId, rawPath, authorizedRootsNow())
        };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.post(
    '/api/chats/:chatId/workspace/open-local',
    async (request, reply) => {
      if (!assertLoopbackBoundary(request, reply)) return;
      if (getRequestAccessContext(request)?.authMode === 'paired_device') {
        return reply.code(403).send(HOST_GUI_LOCAL_ONLY_ERROR);
      }
      const chatId = beginWorkspaceRequest(request, reply);
      if (chatId === null) return;

      const body = request.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: 'Request body must be a JSON object.'
        });
      }
      const record = body as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        if (key !== 'relativePath' && key !== 'line' && key !== 'appId') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Request contains unknown field '${key}'.`
          });
        }
      }
      if (record.relativePath !== undefined && typeof record.relativePath !== 'string') {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'relativePath' must be a string."
        });
      }
      if (
        record.line !== undefined &&
        (typeof record.line !== 'number' || !Number.isInteger(record.line) || record.line < 1)
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'line' must be a positive integer."
        });
      }
      if (
        record.appId !== undefined &&
        (typeof record.appId !== 'string' || record.appId.trim() === '')
      ) {
        return reply.code(400).send({
          error: 'invalid_request',
          message: "'appId' must be a non-empty string."
        });
      }

      try {
        const target = await resolveChatAuthorizedTarget(
          chat.service,
          chatId,
          record.relativePath as string | undefined,
          authorizedRootsNow(),
          { requireFile: false }
        );
        const baseExecutor = options.localAppExecutor ?? defaultLocalAppExecutor;
        const result = await openLocalTarget({
          targetPath: target.targetPath,
          isDirectory: target.isDirectory,
          ...(record.appId === undefined ? {} : { appId: record.appId as string }),
          ...(record.line === undefined ? {} : { line: record.line as number }),
          ...(options.discoverLocalAppsOptions === undefined
            ? {}
            : { discoverOptions: options.discoverLocalAppsOptions }),
          executor: async (command, args, execOptions) => {
            verifyResolvedChatTargetIdentity(target);
            return baseExecutor(command, args, execOptions);
          }
        });
        return { data: result };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError || error instanceof LocalAppError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.get(
    '/api/chats/:chatId/workspace/file-preview',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const chatId = beginWorkspaceRequest(request, reply);
      if (chatId === null) return;

      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'path') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Query contains unknown parameter '${key}'.`
          });
        }
      }
      if (typeof query.path !== 'string' || query.path === '') {
        return reply.code(400).send({
          error: 'workspace_path_invalid',
          message: "'path' query parameter is required."
        });
      }

      try {
        const preview = await inspectWorkspaceFilePreview(
          chat.service,
          chatId,
          query.path,
          authorizedRootsNow()
        );
        reply.header('x-content-type-options', 'nosniff');
        if (preview.kind === 'image') {
          reply.header(
            'content-security-policy',
            "default-src 'none'; style-src 'unsafe-inline'; sandbox"
          );
          reply.type(preview.contentType);
          return reply.send(preview.content);
        }

        const accept =
          typeof request.headers.accept === 'string' ? request.headers.accept.toLowerCase() : '';
        if (accept.includes('text/plain') && !accept.includes('application/json')) {
          reply.header(
            'content-security-policy',
            "default-src 'none'; sandbox"
          );
          reply.type('text/plain; charset=utf-8');
          return reply.send(preview.content);
        }
        return { data: preview };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );

  app.get(
    '/api/chats/:chatId/workspace/file-diff',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const chatId = beginWorkspaceRequest(request, reply);
      if (chatId === null) return;

      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (key !== 'path') {
          return reply.code(400).send({
            error: 'invalid_request',
            message: `Query contains unknown parameter '${key}'.`
          });
        }
      }
      if (typeof query.path !== 'string' || query.path === '') {
        return reply.code(400).send({
          error: 'workspace_path_invalid',
          message: "'path' query parameter is required."
        });
      }

      try {
        const diff = await inspectWorkspaceFileDiff(
          chat.service,
          chatId,
          query.path,
          authorizedRootsNow()
        );
        return { data: diff };
      } catch (error) {
        if (error instanceof WorkspaceInspectorError) {
          return reply.code(error.status).send({
            error: error.code,
            message: error.message
          });
        }
        throw error;
      }
    }
  );
}

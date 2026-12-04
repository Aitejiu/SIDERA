import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { ChatModule } from '@workbench/chat';

import { localRequestBoundaryError } from '../config.js';
import {
  WorkspaceInspectorError,
  createWorkspaceAuthorizedRoots,
  inspectChatWorkspace,
  readChatWorkspaceTree
} from '../workspace-inspector.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface RegisterChatWorkspaceRoutesOptions {
  readonly projectRoots?: readonly string[];
  readonly defaultWorkspaceDirectory?: string;
}

function beginWorkspaceRequest(request: FastifyRequest, reply: FastifyReply): string | null {
  const boundary = localRequestBoundaryError({
    hostname: request.hostname,
    origin: request.headers.origin,
    remoteAddress: request.raw.socket.remoteAddress
  });
  if (boundary !== null) {
    reply.code(403).send({ error: boundary.code, message: boundary.message });
    return null;
  }

  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');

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
  const authorizedRoots = createWorkspaceAuthorizedRoots({
    projectRoots: options.projectRoots,
    defaultWorkspaceDirectory: options.defaultWorkspaceDirectory
  });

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
        data: await inspectChatWorkspace(chat.service, chatId, authorizedRoots)
      };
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
          data: await readChatWorkspaceTree(chat.service, chatId, rawPath, authorizedRoots)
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
}

import type { FastifyInstance } from 'fastify';
import { optionalRecord } from '../../shared/http-errors.js';

export interface TaskSpaceCliDispatcher {
  handleCli(route: string, payload: Record<string, unknown>): Promise<unknown>;
}

function mergeQueryAndBody(
  query: unknown,
  body: unknown
): Record<string, unknown> {
  const queryRecord = optionalRecord(query, 'Query parameters');
  const bodyRecord = optionalRecord(body, 'Request body');
  return { ...queryRecord, ...bodyRecord };
}

const POST_ROUTES: readonly string[] = [
  'agent-context',
  'task/board',
  'task/conventions',
  'task/blackboard',
  'task/create',
  'task/list',
  'task/update',
  'demand/list',
  'demand/create',
  'demand/update',
  'demand/propose-role',
  'demand/open-gate',
  'demand/resolve-gate',
  'worktree/ensure',
  'worktree/archive-branch',
  'worktree/recall',
  'dispatch/create',
  'dispatch/status',
  'dispatch/ask',
  'dispatch/report',
  'studio/role-list',
  'studio/role-create',
  'studio/mcp-list',
  'studio/runtimes-list',
  'studio/runtimes-models',
  'skills/list',
  'skills/get',
  'share/create'
];

const GET_ALIAS_ROUTES: readonly string[] = [
  'agent-context',
  'task/board',
  'task/conventions',
  'task/blackboard',
  'task/list',
  'demand/list',
  'dispatch/status',
  'studio/role-list',
  'studio/mcp-list',
  'studio/runtimes-list',
  'studio/runtimes-models',
  'skills/list',
  'skills/get'
];

export function registerTaskSpaceCliRoutes(
  app: FastifyInstance,
  dispatcher: TaskSpaceCliDispatcher
): void {
  for (const route of POST_ROUTES) {
    app.post(`/api/cli/${route}`, async (request) => {
      const payload = mergeQueryAndBody(request.query, request.body);
      return dispatcher.handleCli(route, payload);
    });
  }
  for (const route of GET_ALIAS_ROUTES) {
    app.get(`/api/cli/${route}`, async (request) => {
      const payload = mergeQueryAndBody(request.query, undefined);
      return dispatcher.handleCli(route, payload);
    });
  }
}

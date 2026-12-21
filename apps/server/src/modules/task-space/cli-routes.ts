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
  'demand/list',
  'demand/create',
  'demand/update',
  'demand/propose-role',
  'demand/open-gate',
  'worktree/ensure',
  'dispatch/create',
  'dispatch/status',
  'dispatch/ask',
  'dispatch/report',
  'studio/role-create',
  'skills/list',
  'skills/get',
  'share/create'
];

const GET_ALIAS_ROUTES: readonly string[] = [
  'agent-context',
  'demand/list',
  'dispatch/status',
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

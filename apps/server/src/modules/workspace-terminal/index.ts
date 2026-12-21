import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  asRecord,
  badRequest,
  forbidden,
  optionalRecord
} from '../../shared/http-errors.js';
import { openSseStream } from '../../shared/sse.js';
import { isUiClientRequest, wrapUiData } from '../../shared/ui-events.js';
import {
  createWorkspaceTerminalManager,
  type WorkspaceTerminalManager,
  type WorkspaceTerminalManagerOptions,
  type WorkspaceTerminalSummary
} from './manager.js';

export type {
  TerminalInputResult,
  TerminalResizeResult,
  WorkspaceTerminalManager,
  WorkspaceTerminalManagerOptions,
  WorkspaceTerminalSummary
} from './manager.js';
export type {
  PtyExitEvent,
  PtyProcessHandle,
  PtySpawner,
  PtySpawnOptions
} from './pty-bridge.js';
export {
  TERMINAL_ENV_BLOCKLIST,
  createBracketedPasteTracker,
  createDefaultPtySpawner,
  resolveDefaultShell,
  sanitizeTerminalEnv
} from './pty-bridge.js';

export interface WorkspaceTerminalModuleOptions extends WorkspaceTerminalManagerOptions {}

export interface WorkspaceTerminalModule {
  readonly name: 'workspace-terminal';
  readonly manager: WorkspaceTerminalManager;
  register(app: FastifyInstance): void;
  dispose(): Promise<void>;
}

function requireParam(params: unknown, key: string): string {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest(`${key} is required`);
  }
  return value.trim();
}

function hasNonEmptyHeader(value: string | string[] | undefined): boolean {
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
  }
  return typeof value === 'string' && value.trim().length > 0;
}

function assertTerminalOwner(request: FastifyRequest): void {
  if (request.accessContext?.authMode !== 'local_loopback') {
    throw forbidden(
      'Interactive workspace terminals require local loopback human access',
      'local_owner_required'
    );
  }
  if (
    hasNonEmptyHeader(request.headers['x-sidera-cli-token']) ||
    hasNonEmptyHeader(request.headers.authorization)
  ) {
    throw forbidden(
      'Interactive workspace terminals are reserved for the local human owner',
      'terminal_owner_only'
    );
  }
}

function parseAfterSeq(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw badRequest('afterSeq must be a non-negative integer');
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw badRequest('afterSeq must be a non-negative integer');
  }
  return parsed;
}

export function createWorkspaceTerminalModule(
  options: WorkspaceTerminalModuleOptions
): WorkspaceTerminalModule {
  const manager = createWorkspaceTerminalManager(options);

  return {
    name: 'workspace-terminal',
    manager,

    register(app: FastifyInstance): void {
      app.get('/api/chats/:chatId/terminals', async (request) => {
        assertTerminalOwner(request);
        const chatId = requireParam(request.params, 'chatId');
        const terminals: readonly WorkspaceTerminalSummary[] =
          await manager.listTerminals(chatId);
        if (isUiClientRequest(request)) return wrapUiData({ items: terminals });
        return { terminals };
      });

      app.post('/api/chats/:chatId/terminals', async (request, reply) => {
        assertTerminalOwner(request);
        const chatId = requireParam(request.params, 'chatId');
        const body = optionalRecord(request.body);
        const terminal = await manager.createTerminal(chatId, {
          ...(body.cols !== undefined ? { cols: body.cols } : {}),
          ...(body.rows !== undefined ? { rows: body.rows } : {}),
          ...(body.title !== undefined ? { title: body.title } : {})
        });
        if (isUiClientRequest(request)) {
          return reply.code(201).send(wrapUiData(terminal));
        }
        return reply.code(201).send({ terminal });
      });

      app.get('/api/workspace-terminals/:terminalId/events', async (request, reply) => {
        assertTerminalOwner(request);
        const terminalId = requireParam(request.params, 'terminalId');
        const query = optionalRecord(request.query, 'Query parameters');
        const afterSeq = parseAfterSeq(query.afterSeq);
        const rawLastEventId = request.headers['last-event-id'];
        const lastEventIdHeader = Array.isArray(rawLastEventId)
          ? rawLastEventId[0]
          : rawLastEventId;
        let lastEventId: number | null = null;
        if (typeof lastEventIdHeader === 'string' && /^\d+$/.test(lastEventIdHeader.trim())) {
          const parsed = Number(lastEventIdHeader.trim());
          if (Number.isSafeInteger(parsed) && parsed >= 0) lastEventId = parsed;
        }
        const cursor =
          lastEventId !== null ? Math.max(afterSeq ?? 0, lastEventId) : afterSeq;
        manager.assertTerminalExists(terminalId);
        const stream = openSseStream(reply);
        const cleanup = manager.attachClient(terminalId, cursor, stream);
        reply.raw.once('close', cleanup);
        if (stream.closed) cleanup();
      });

      app.post('/api/workspace-terminals/:terminalId/input', async (request) => {
        assertTerminalOwner(request);
        const terminalId = requireParam(request.params, 'terminalId');
        const body = asRecord(request.body);
        if (typeof body.data !== 'string') {
          throw badRequest('data must be a string');
        }
        if (
          body.repairBracketedPaste !== undefined &&
          typeof body.repairBracketedPaste !== 'boolean'
        ) {
          throw badRequest('repairBracketedPaste must be a boolean');
        }
        const result = manager.input(terminalId, body.data, body.repairBracketedPaste === true);
        return isUiClientRequest(request) ? wrapUiData(result) : result;
      });

      app.post('/api/workspace-terminals/:terminalId/resize', async (request) => {
        assertTerminalOwner(request);
        const terminalId = requireParam(request.params, 'terminalId');
        const body = asRecord(request.body);
        if (body.cols === undefined || body.rows === undefined) {
          throw badRequest('cols and rows are required');
        }
        const result = manager.resize(terminalId, body.cols, body.rows);
        if (isUiClientRequest(request)) {
          return wrapUiData({ cols: result.cols, rows: result.rows });
        }
        return result;
      });

      app.delete('/api/workspace-terminals/:terminalId', async (request) => {
        assertTerminalOwner(request);
        const terminalId = requireParam(request.params, 'terminalId');
        const result = await manager.close(terminalId);
        return isUiClientRequest(request) ? wrapUiData(result) : result;
      });
    },

    dispose(): Promise<void> {
      return manager.dispose();
    }
  };
}

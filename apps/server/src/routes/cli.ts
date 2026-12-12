import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type { FastifyInstance, FastifyReply } from 'fastify';

import type { CatalogModule, ResourceSummary, RoleDraft } from '@sidera/catalog';
import type { ChatInputView, ChatModule, ChatSummary } from '@sidera/chat';
import { isExecutionPermissionMode, type RuntimeModule } from '@sidera/runtime';

import {
  CliHttpError,
  type AuthenticatedCliCaller,
  type CliAuthManager
} from '../cli/auth.js';
import { getBuiltinSkillGuide, listBuiltinSkillGuides } from '../cli/skills-guides.js';
import { buildAgentContextPayload } from '../cli/specs.js';
import type { UiEventBus } from '../cli/ui-events.js';
import { validateTreeRelativePath } from '../workspace-inspector.js';
import { assertLoopbackRequest } from './ui-events.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTIVE_WAIT_INPUT_STATUSES = new Set(['preparing', 'accepted', 'running', 'waiting']);
const SKIPPED_WALK_DIRS = new Set(['.git', 'node_modules', 'dist', '.sidera', '.next']);
const MAX_WALK_DEPTH = 8;
const MAX_WALK_ENTRIES = 3000;

export interface RegisterCliRoutesOptions {
  readonly auth: CliAuthManager;
  readonly uiEvents: UiEventBus;
  readonly runtime: RuntimeModule;
  readonly catalog: CatalogModule;
  readonly chat: ChatModule;
  readonly defaultWorkspaceDirectory: string;
  readonly startedAt: string;
  readonly version: string;
}

function asObject(body: unknown, label = 'Request body'): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CliHttpError(400, 'invalid_request', `${label} must be a JSON object.`);
  }
  return body as Record<string, unknown>;
}

function optionalUuid(raw: unknown, fieldName: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw.trim())) {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be a valid UUID.`);
  }
  return raw.trim();
}

function requiredUuid(raw: unknown, fieldName: string): string {
  if (typeof raw !== 'string' || !UUID_PATTERN.test(raw.trim())) {
    throw new CliHttpError(400, 'invalid_request', `'${fieldName}' must be a valid UUID.`);
  }
  return raw.trim();
}

function isChatSettled(summary: ChatSummary, inputs: readonly ChatInputView[]): boolean {
  if (summary.currentInputId !== undefined || summary.currentExecutionId !== undefined) {
    return false;
  }
  for (const input of inputs) {
    if (ACTIVE_WAIT_INPUT_STATUSES.has(input.status)) return false;
    if (!summary.queuePaused && input.status === 'pending') return false;
  }
  return true;
}

function assertNoParentEscape(rawPath: string): string {
  if (rawPath.includes('\0')) {
    throw new CliHttpError(400, 'invalid_request', 'Path cannot contain NUL bytes.');
  }
  const normalized = rawPath.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (normalized === '' || normalized === '.' || normalized === '..') {
    throw new CliHttpError(400, 'invalid_request', 'A non-empty relative path is required.');
  }
  const parts = normalized.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new CliHttpError(403, 'workspace_unauthorized', 'Path contains invalid traversal segment.');
  }
  return normalized;
}

function safeResolveWorkspaceFile(
  workspaceDirectory: string,
  rawPath: string,
  allowUnmatchedRelative = false
): string {
  const trimmed = rawPath.trim();
  if (trimmed === '' || trimmed.includes('\0')) {
    throw new CliHttpError(400, 'invalid_request', "'path' must be a non-empty string.");
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(workspaceDirectory);
    const st = lstatSync(canonicalRoot);
    if (!st.isDirectory()) {
      throw new CliHttpError(403, 'workspace_unauthorized', 'Chat workspace is not a directory.');
    }
  } catch (error) {
    if (error instanceof CliHttpError) throw error;
    throw new CliHttpError(403, 'workspace_unauthorized', 'Chat workspace directory is unavailable.');
  }

  let candidateRel: string;
  if (path.isAbsolute(trimmed)) {
    let realTarget: string;
    try {
      realTarget = realpathSync(trimmed);
    } catch {
      realTarget = path.resolve(trimmed);
    }
    const relFromReal = path.relative(canonicalRoot, realTarget);
    const relFromRaw = path.relative(path.resolve(workspaceDirectory), path.resolve(trimmed));
    const chosen =
      !relFromReal.startsWith('..') && !path.isAbsolute(relFromReal)
        ? relFromReal
        : !relFromRaw.startsWith('..') && !path.isAbsolute(relFromRaw)
          ? relFromRaw
          : undefined;
    if (chosen === undefined || chosen === '') {
      throw new CliHttpError(
        403,
        'workspace_unauthorized',
        'Absolute path outside the authorized chat workspace is forbidden.'
      );
    }
    candidateRel = assertNoParentEscape(chosen);
  } else {
    candidateRel = assertNoParentEscape(trimmed);
  }

  // Try exact match first
  const exactAbs = path.join(canonicalRoot, candidateRel);
  try {
    const st = lstatSync(exactAbs);
    if (st.isSymbolicLink()) {
      throw new CliHttpError(403, 'workspace_unauthorized', 'Refusing symlink path in workspace.');
    }
    if (st.isDirectory()) {
      throw new CliHttpError(400, 'invalid_request', `'${candidateRel}' is a directory, not a file.`);
    }
    if (st.isFile()) {
      const realFile = realpathSync(exactAbs);
      if (!realFile.startsWith(`${canonicalRoot}${path.sep}`)) {
        throw new CliHttpError(403, 'workspace_unauthorized', 'Resolved file escapes workspace.');
      }
      return candidateRel;
    }
  } catch (error) {
    if (error instanceof CliHttpError) throw error;
  }

  // Bare filename or suffix lookup within bounded workspace BFS
  const isBare = !candidateRel.includes('/');
  const suffix = `/${candidateRel}`;
  const matches: string[] = [];
  const queue: { readonly dir: string; readonly relPrefix: string; readonly depth: number }[] = [
    { dir: canonicalRoot, relPrefix: '', depth: 0 }
  ];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_WALK_ENTRIES) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_WALK_ENTRIES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_WALK_DIRS.has(entry.name) || current.depth >= MAX_WALK_DEPTH) continue;
        queue.push({
          dir: path.join(current.dir, entry.name),
          relPrefix: current.relPrefix === '' ? entry.name : `${current.relPrefix}/${entry.name}`,
          depth: current.depth + 1
        });
      } else if (entry.isFile()) {
        const rel = current.relPrefix === '' ? entry.name : `${current.relPrefix}/${entry.name}`;
        if (isBare ? entry.name === candidateRel : rel === candidateRel || rel.endsWith(suffix)) {
          matches.push(rel);
        }
      }
    }
  }

  if (matches.length > 0) {
    matches.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    return matches[0]!;
  }

  if (allowUnmatchedRelative) {
    return validateTreeRelativePath(candidateRel);
  }
  throw new CliHttpError(404, 'file_not_found', `File '${trimmed}' was not found in workspace.`);
}

async function injectInternalJson(
  app: FastifyInstance,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
): Promise<unknown> {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: '127.0.0.1',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
  let parsed: unknown;
  try {
    parsed = res.json();
  } catch {
    throw new CliHttpError(res.statusCode, 'internal_error', 'Unexpected non-JSON route response.');
  }
  if (res.statusCode >= 400) {
    const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    throw new CliHttpError(
      res.statusCode,
      typeof rec.error === 'string' ? rec.error : 'request_failed',
      typeof rec.message === 'string' ? rec.message : `Internal call failed (${res.statusCode}).`
    );
  }
  const rec = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  return rec.data !== undefined ? rec.data : parsed;
}

function sendCliSuccess(reply: FastifyReply, data: unknown, statusCode = 200): { ok: true; data: unknown } {
  reply.code(statusCode);
  return { ok: true, data };
}

export function registerCliRoutes(
  app: FastifyInstance,
  options: RegisterCliRoutesOptions
): void {
  const { auth, uiEvents, runtime, catalog, chat, defaultWorkspaceDirectory, startedAt, version } =
    options;

  const authorize = async (
    request: import('fastify').FastifyRequest,
    planAllowed: boolean
  ): Promise<{ readonly caller: AuthenticatedCliCaller; readonly permissionMode: string | undefined }> => {
    assertLoopbackRequest(request);
    const caller = auth.authenticateHeaderToken(request.headers['x-sidera-cli-token']);
    const permissionMode = await auth.assertCallerActiveAndPlanGate(caller, planAllowed);
    return { caller, permissionMode };
  };

  app.get('/api/cli/status', async (request, reply) => {
    const { caller, permissionMode } = await authorize(request, true);
    const [chats, roles, runtimes] = await Promise.all([
      chat.service.list({ includeArchived: false }),
      catalog.service.listRoles({ includeArchived: false }),
      runtime.installations.list()
    ]);
    const visibleChats =
      caller.mode === 'local_owner'
        ? chats.length
        : chats.filter((c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId).length;
    return sendCliSuccess(reply, {
      status: 'ok',
      version,
      startedAt,
      baseUrl: auth.baseUrl,
      caller: {
        mode: caller.mode,
        orchestrationDepth: caller.orchestrationDepth,
        ...(caller.mode === 'agent_session'
          ? {
              chatId: caller.chatId,
              ...(caller.roleId === undefined ? {} : { roleId: caller.roleId }),
              ...(caller.parentChatId === undefined ? {} : { parentChatId: caller.parentChatId }),
              ...(caller.workspaceDirectory === undefined
                ? {}
                : { workspaceDirectory: caller.workspaceDirectory }),
              ...(permissionMode === undefined ? {} : { permissionMode })
            }
          : {})
      },
      counts: {
        chats: visibleChats,
        roles: roles.length,
        runtimes: runtimes.length
      },
      domains: ['status', 'whoami', 'agent-context', 'skills', 'chat', 'studio', 'ui']
    });
  });

  app.get('/api/cli/agent-context', async (request, reply) => {
    const { caller, permissionMode } = await authorize(request, true);
    const payload = buildAgentContextPayload({
      baseUrl: auth.baseUrl,
      caller: {
        mode: caller.mode,
        orchestrationDepth: caller.orchestrationDepth,
        ...(caller.mode === 'agent_session'
          ? {
              chatId: caller.chatId,
              ...(caller.roleId === undefined ? {} : { roleId: caller.roleId }),
              ...(caller.parentChatId === undefined ? {} : { parentChatId: caller.parentChatId }),
              ...(caller.workspaceDirectory === undefined
                ? {}
                : { workspaceDirectory: caller.workspaceDirectory }),
              ...(permissionMode === undefined ? {} : { permissionMode })
            }
          : {})
      }
    });
    return sendCliSuccess(reply, payload);
  });

  // --- Skills ---

  app.get('/api/cli/skills/guides', async (request, reply) => {
    await authorize(request, true);
    const topic = (request.query as { topic?: string }).topic?.trim();
    if (topic) {
      const guide = getBuiltinSkillGuide(topic);
      if (guide === undefined) {
        throw new CliHttpError(404, 'not_found', `Skill guide '${topic}' was not found.`);
      }
      return sendCliSuccess(reply, guide);
    }
    return sendCliSuccess(reply, listBuiltinSkillGuides());
  });

  app.get('/api/cli/skills', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const all = await catalog.service.listResources({ includeArchived });
    return sendCliSuccess(
      reply,
      all.filter((res) => res.kind === 'skill')
    );
  });

  app.get('/api/cli/skills/:idOrName', async (request, reply) => {
    await authorize(request, true);
    const rawKey = decodeURIComponent(String((request.params as { idOrName: string }).idOrName)).trim();
    if (rawKey === '') {
      throw new CliHttpError(400, 'invalid_request', 'Skill id or name is required.');
    }
    const allSkills = (await catalog.service.listResources({ includeArchived: true })).filter(
      (res) => res.kind === 'skill'
    );
    let target: ResourceSummary | undefined;
    if (UUID_PATTERN.test(rawKey)) {
      target = allSkills.find((res) => res.resourceId === rawKey);
    } else {
      target =
        allSkills.find((res) => !res.archived && res.name === rawKey) ??
        allSkills.find((res) => res.name === rawKey);
    }
    if (target === undefined) {
      throw new CliHttpError(404, 'resource_not_found', `Skill '${rawKey}' was not found.`);
    }
    const pkg = await catalog.service.readResourcePackage(
      {
        resourceId: target.resourceId,
        revision: target.revision
      },
      { actor: 'local-owner', action: 'manage' }
    );
    return sendCliSuccess(reply, { resource: target, package: pkg });
  });

  app.post('/api/cli/skills/import', async (request, reply) => {
    await authorize(request, false);
    const body = asObject(request.body);
    if (typeof body.directory !== 'string' || body.directory.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'directory' must be a non-empty string.");
    }
    const roleId = optionalUuid(body.roleId, 'roleId');
    const data = await injectInternalJson(app, 'POST', '/api/skills/import-directory', {
      directory: body.directory.trim(),
      ...(roleId === undefined ? {} : { roleId })
    });
    uiEvents.publish({ type: 'catalog.changed', resource: 'resources' });
    return sendCliSuccess(reply, data);
  });

  // --- Chats ---

  app.get('/api/cli/chats', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const all = await chat.service.list({ includeArchived });
    const filtered =
      caller.mode === 'local_owner'
        ? all
        : all.filter((c) => c.chatId === caller.chatId || c.parentChatId === caller.chatId);
    return sendCliSuccess(reply, filtered);
  });

  app.post('/api/cli/chats', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const roleId = requiredUuid(body.roleId, 'roleId');
    const requestedParent = optionalUuid(body.parentChatId, 'parentChatId');

    if (caller.mode === 'agent_session') {
      if (caller.orchestrationDepth >= 1) {
        throw new CliHttpError(
          403,
          'cli_orchestration_depth_exceeded',
          'Orchestration depth >= 1 cannot create child chats.'
        );
      }
      if (requestedParent !== undefined && requestedParent !== caller.chatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'agent_session may create chats only under its own caller.chatId.'
        );
      }
    }

    const parentChatId =
      caller.mode === 'agent_session' ? caller.chatId : requestedParent;
    if (body.permissionMode !== undefined && !isExecutionPermissionMode(body.permissionMode)) {
      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
    }

    const created = await chat.service.create({
      roleId,
      ...(typeof body.title === 'string' && body.title.trim() !== ''
        ? { title: body.title.trim() }
        : {}),
      ...(typeof body.directory === 'string' && body.directory.trim() !== ''
        ? { directory: body.directory.trim() }
        : {}),
      ...(parentChatId === undefined ? {} : { parentChatId }),
      ...(body.permissionMode === undefined
        ? {}
        : { permissionMode: body.permissionMode })
    });

    if (parentChatId !== undefined) {
      const parentDepth =
        caller.mode === 'agent_session'
          ? caller.orchestrationDepth
          : auth.getChatOrchestrationDepth(parentChatId);
      auth.setChatOrchestrationDepth(created.chatId, parentDepth + 1);
    }

    uiEvents.publish({ type: 'chats.changed', chatId: created.chatId, reason: 'created' });
    return sendCliSuccess(reply, created, 201);
  });

  app.get('/api/cli/chats/:chatId', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    return sendCliSuccess(reply, summary);
  });

  app.get('/api/cli/chats/:chatId/records', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const query = request.query as { afterSequence?: string; limit?: string };
    const afterSeq = query.afterSequence === undefined ? 0 : Number(query.afterSequence);
    const limit = query.limit === undefined ? 200 : Number(query.limit);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new CliHttpError(400, 'invalid_request', "'afterSequence' must be a non-negative integer.");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new CliHttpError(400, 'invalid_request', "'limit' must be 1..1000.");
    }
    const page = await chat.service.records(chatId, afterSeq, limit);
    return sendCliSuccess(reply, page);
  });

  app.get('/api/cli/chats/:chatId/diff', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const query = request.query as { executionId?: string };
    let executionId = optionalUuid(query.executionId, 'executionId');
    if (executionId === undefined) {
      executionId = summary.currentExecutionId;
    }
    if (executionId === undefined) {
      const inputs = await chat.service.inputs(chatId, { limit: 100 });
      for (let i = inputs.length - 1; i >= 0; i -= 1) {
        if (inputs[i]!.executionId !== undefined) {
          executionId = inputs[i]!.executionId;
          break;
        }
      }
    }
    if (executionId === undefined) {
      return sendCliSuccess(reply, {
        chatId,
        status: 'unavailable',
        reasonCode: 'no_executions',
        files: []
      });
    }
    const snapshot = await chat.service.turnSnapshot(chatId, executionId);
    return sendCliSuccess(reply, { chatId, executionId, snapshot });
  });

  app.post('/api/cli/chats/:chatId/messages', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const inputId = optionalUuid(body.inputId, 'inputId') ?? randomUUID();
    if (typeof body.text !== 'string' || body.text.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'text' must be a non-empty string.");
    }
    const receipt = await chat.service.submit(chatId, {
      inputId,
      kind: 'message',
      text: body.text
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'message_submitted' });
    return sendCliSuccess(reply, receipt);
  });

  app.get('/api/cli/chats/:chatId/wait', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const rawTimeout = (request.query as { timeoutMs?: string }).timeoutMs;
    const timeoutMs =
      rawTimeout === undefined ? 30_000 : Math.min(600_000, Math.max(0, Number(rawTimeout)));
    if (!Number.isFinite(timeoutMs)) {
      throw new CliHttpError(400, 'invalid_request', "'timeoutMs' must be a finite number.");
    }

    const snapshotState = async () => {
      const [summary, inputs] = await Promise.all([
        chat.service.read(chatId),
        chat.service.inputs(chatId, { limit: 100 })
      ]);
      return {
        summary,
        inputs,
        latestInput: inputs[inputs.length - 1],
        settled: isChatSettled(summary, inputs)
      };
    };

    const result = await new Promise<{
      readonly settled: boolean;
      readonly timedOut?: boolean;
      readonly chat: ChatSummary;
      readonly latestInput?: ChatInputView;
    }>((resolve, reject) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: () => void = () => undefined;
      let checking = false;
      let rerunNeeded = false;

      const finish = (value: {
        readonly settled: boolean;
        readonly timedOut?: boolean;
        readonly chat: ChatSummary;
        readonly latestInput?: ChatInputView;
      }): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        request.raw.off('close', onAbort);
        resolve(value);
      };

      const fail = (error: unknown): void => {
        if (finished) return;
        finished = true;
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe();
        request.raw.off('close', onAbort);
        reject(error);
      };

      const onAbort = (): void => {
        void snapshotState().then(
          (snap) => finish({ settled: snap.settled, chat: snap.summary, ...(snap.latestInput ? { latestInput: snap.latestInput } : {}) }),
          fail
        );
      };

      const evaluate = async (): Promise<void> => {
        if (finished) return;
        if (checking) {
          rerunNeeded = true;
          return;
        }
        checking = true;
        try {
          do {
            rerunNeeded = false;
            const snap = await snapshotState();
            if (snap.settled || timeoutMs === 0) {
              finish({
                settled: snap.settled,
                ...(snap.settled || timeoutMs > 0 ? {} : { timedOut: true }),
                chat: snap.summary,
                ...(snap.latestInput ? { latestInput: snap.latestInput } : {})
              });
              return;
            }
          } while (rerunNeeded && !finished);
        } catch (error) {
          fail(error);
        } finally {
          checking = false;
        }
      };

      unsubscribe = chat.service.subscribeRecords(
        chatId,
        () => {
          void evaluate();
        },
        () => {
          void evaluate();
        }
      );

      request.raw.on('close', onAbort);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          void snapshotState().then(
            (snap) =>
              finish({
                settled: snap.settled,
                ...(!snap.settled ? { timedOut: true } : {}),
                chat: snap.summary,
                ...(snap.latestInput ? { latestInput: snap.latestInput } : {})
              }),
            fail
          );
        }, timeoutMs);
        timer.unref?.();
      }

      void evaluate();
    });

    return sendCliSuccess(reply, result);
  });

  app.post('/api/cli/chats/:chatId/interrupt', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const receipt = await chat.service.stop(chatId, { operationId: randomUUID() });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'interrupted' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/resume', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const receipt = await chat.service.resumeQueue(chatId);
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'resumed' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/rename', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (typeof body.title !== 'string' || body.title.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'title' must be a non-empty string.");
    }
    const updated = await chat.service.rename(chatId, {
      title: body.title.trim(),
      ...(typeof body.expectedRevision === 'number'
        ? { expectedRevision: body.expectedRevision }
        : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'renamed' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/archive', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const body = request.body === undefined ? {} : asObject(request.body);
    const expectedRevision =
      typeof body.expectedRevision === 'number' ? body.expectedRevision : summary.revision;
    const archived = await chat.service.archive(chatId, { expectedRevision });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'archived' });
    return sendCliSuccess(reply, archived);
  });

  app.post('/api/cli/chats/:chatId/pin', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (typeof body.pinned !== 'boolean') {
      throw new CliHttpError(400, 'invalid_request', "'pinned' must be a boolean.");
    }
    const updated = await chat.service.setPinned(chatId, { pinned: body.pinned });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'pinned' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/settings', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    const summary = await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const expectedRevision =
      typeof body.expectedRevision === 'number' ? body.expectedRevision : summary.revision;
    const updated = await chat.service.updateSettings(chatId, {
      expectedRevision,
      ...(body.model !== undefined ? { model: body.model as ChatSummary['settings']['model'] | null } : {}),
      ...(body.thinking !== undefined
        ? { thinking: body.thinking as ChatSummary['settings']['thinking'] | null }
        : {}),
      ...(body.permissionMode !== undefined
        ? {
            permissionMode:
              body.permissionMode === null
                ? null
                : isExecutionPermissionMode(body.permissionMode)
                  ? body.permissionMode
                  : (() => {
                      throw new CliHttpError(400, 'invalid_request', 'Invalid permissionMode.');
                    })()
          }
        : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'settings' });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/chats/:chatId/todos', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    if (!Array.isArray(body.items)) {
      throw new CliHttpError(400, 'invalid_request', "'items' must be an array.");
    }
    const receipt = await chat.service.updateTodos(chatId, {
      items: body.items as Parameters<ChatModule['service']['updateTodos']>[1]['items']
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'todo_updated' });
    return sendCliSuccess(reply, receipt);
  });

  app.post('/api/cli/chats/:chatId/note', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const chatId = String((request.params as { chatId: string }).chatId);
    await auth.assertChatScope(caller, chatId);
    const body = asObject(request.body);
    const record = await chat.service.appendAgentNote(chatId, {
      text: typeof body.text === 'string' ? body.text : '',
      ...(typeof body.status === 'string' ? { status: body.status } : {})
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'agent_note' });
    return sendCliSuccess(reply, record);
  });

  // --- Studio ---

  app.get('/api/cli/studio/roles', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const roles = await catalog.service.listRoles({ includeArchived });
    return sendCliSuccess(reply, roles);
  });

  app.get('/api/cli/studio/roles/:roleId', async (request, reply) => {
    await authorize(request, true);
    const roleId = requiredUuid((request.params as { roleId: string }).roleId, 'roleId');
    const role = await catalog.service.getRole({ roleId });
    return sendCliSuccess(reply, role);
  });

  app.post('/api/cli/studio/roles/:roleId/update', async (request, reply) => {
    await authorize(request, false);
    const roleId = requiredUuid((request.params as { roleId: string }).roleId, 'roleId');
    const body = asObject(request.body);
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be an integer.");
    }
    const draft: {
      name?: string;
      description?: string;
      instructions?: string;
      runtimeConfigId?: string | null;
    } = {};
    if (typeof body.name === 'string') draft.name = body.name;
    if (typeof body.description === 'string') draft.description = body.description;
    if (typeof body.instructions === 'string') draft.instructions = body.instructions;
    if (body.runtimeConfigId === null) {
      draft.runtimeConfigId = null;
    } else if (body.runtimeConfigId !== undefined) {
      draft.runtimeConfigId = requiredUuid(body.runtimeConfigId, 'runtimeConfigId');
    }
    const updated = await catalog.service.updateRole(roleId, body.expectedRevision, draft as RoleDraft);
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: roleId });
    return sendCliSuccess(reply, updated);
  });

  app.post('/api/cli/studio/roles/:roleId/runtime-config', async (request, reply) => {
    await authorize(request, false);
    const roleId = requiredUuid((request.params as { roleId: string }).roleId, 'roleId');
    const body = asObject(request.body);
    if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision)) {
      throw new CliHttpError(400, 'invalid_request', "'expectedRevision' must be an integer.");
    }
    const runtimeConfigId =
      body.runtimeConfigId === null
        ? null
        : requiredUuid(body.runtimeConfigId, 'runtimeConfigId');
    const updated = await catalog.service.updateRole(roleId, body.expectedRevision, {
      runtimeConfigId
    });
    uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: roleId });
    return sendCliSuccess(reply, updated);
  });

  app.get('/api/cli/studio/runtimes', async (request, reply) => {
    await authorize(request, true);
    const [installations, preferences] = await Promise.all([
      runtime.installations.list(),
      runtime.installations.getPreferences()
    ]);
    return sendCliSuccess(reply, { installations, preferences });
  });

  app.get('/api/cli/studio/runtimes/:runtimeId/models', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const runtimeId = requiredUuid((request.params as { runtimeId: string }).runtimeId, 'runtimeId');
    const workspaceDirectory =
      caller.mode === 'agent_session' && caller.workspaceDirectory !== undefined
        ? caller.workspaceDirectory
        : defaultWorkspaceDirectory;
    const scopeId =
      caller.mode === 'agent_session'
        ? (caller.roleId ?? caller.chatId)
        : randomUUID();
    const data = await runtime.models.inspect({
      runtimeId,
      workspaceDirectory,
      scopeId
    });
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/runtimes/:runtimeId/status', async (request, reply) => {
    await authorize(request, true);
    const runtimeId = requiredUuid((request.params as { runtimeId: string }).runtimeId, 'runtimeId');
    const data = await injectInternalJson(
      app,
      'GET',
      `/api/runtimes/${encodeURIComponent(runtimeId)}/auth-status`
    );
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/resources', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const resources = await catalog.service.listResources({ includeArchived });
    return sendCliSuccess(reply, resources);
  });

  app.get('/api/cli/studio/mcp', async (request, reply) => {
    await authorize(request, true);
    const includeArchived = (request.query as { includeArchived?: string }).includeArchived === 'true';
    const all = await catalog.service.listResources({ includeArchived });
    const mcpResources = all.filter((res) => res.kind === 'mcp');
    const projected = await Promise.all(
      mcpResources.map(async (res) => {
        try {
          const pkg = await catalog.service.readResourcePackage(
            {
              resourceId: res.resourceId,
              revision: res.revision
            },
            { actor: 'local-owner', action: 'manage' }
          );
          if ('definition' in pkg) {
            return {
              ...res,
              transport: pkg.definition.transport,
              enabled: pkg.definition.enabled,
              credentialIds: pkg.credentialIds
            };
          }
          return res;
        } catch {
          return res;
        }
      })
    );
    return sendCliSuccess(reply, projected);
  });

  app.post('/api/cli/studio/mcp/probe', async (request, reply) => {
    await authorize(request, false);
    const body = asObject(request.body);
    const resourceId = requiredUuid(body.resourceId, 'resourceId');
    const data = await injectInternalJson(app, 'POST', '/api/mcp/probe', {
      resourceId,
      ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {})
    });
    return sendCliSuccess(reply, data);
  });

  app.get('/api/cli/studio/memory', async (request, reply) => {
    await authorize(request, true);
    const data = await injectInternalJson(app, 'GET', '/api/memory-connections');
    return sendCliSuccess(reply, data);
  });

  // --- UI Navigation & Signals ---

  app.post('/api/cli/ui/open-chat', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    const focus = typeof body.focus === 'boolean' ? body.focus : true;
    const record = await chat.service.appendUiCommand(chatId, { action: 'focus_chat' });
    uiEvents.publish({ type: 'ui.open_chat', chatId, focus });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_chat' });
    return sendCliSuccess(reply, { chatId, focus, record });
  });

  app.post('/api/cli/ui/mark-unread', async (request, reply) => {
    const { caller } = await authorize(request, false);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    await auth.assertChatScope(caller, chatId);
    const event = uiEvents.publish({ type: 'chat.unread', chatId });
    return sendCliSuccess(reply, { chatId, event });
  });

  app.post('/api/cli/ui/open-file', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    const summary = await auth.assertChatScope(caller, chatId);
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'path' must be a non-empty string.");
    }
    const workspaceDir = summary.directory ?? defaultWorkspaceDirectory;
    const resolvedPath = safeResolveWorkspaceFile(workspaceDir, body.path, false);
    const record = await chat.service.appendUiCommand(chatId, {
      action: 'open_file',
      path: resolvedPath
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_file' });
    return sendCliSuccess(reply, { chatId, path: resolvedPath, record });
  });

  app.post('/api/cli/ui/open-diff', async (request, reply) => {
    const { caller } = await authorize(request, true);
    const body = asObject(request.body);
    const chatId = requiredUuid(body.chatId, 'chatId');
    const summary = await auth.assertChatScope(caller, chatId);
    let resolvedPath: string | undefined;
    if (body.path !== undefined) {
      if (typeof body.path !== 'string' || body.path.trim() === '') {
        throw new CliHttpError(400, 'invalid_request', "'path' must be a non-empty string.");
      }
      const workspaceDir = summary.directory ?? defaultWorkspaceDirectory;
      resolvedPath = safeResolveWorkspaceFile(workspaceDir, body.path, true);
    }
    if (body.layout !== undefined && body.layout !== 'unified' && body.layout !== 'split') {
      throw new CliHttpError(400, 'invalid_request', "'layout' must be 'unified' or 'split'.");
    }
    const executionId = optionalUuid(body.executionId, 'executionId');
    const record = await chat.service.appendUiCommand(chatId, {
      action: 'open_diff',
      ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
      ...(body.layout === undefined ? {} : { layout: body.layout }),
      ...(executionId === undefined ? {} : { executionId })
    });
    uiEvents.publish({ type: 'chats.changed', chatId, reason: 'ui.open_diff' });
    return sendCliSuccess(reply, {
      chatId,
      ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
      ...(body.layout === undefined ? {} : { layout: body.layout }),
      ...(executionId === undefined ? {} : { executionId }),
      record
    });
  });
}

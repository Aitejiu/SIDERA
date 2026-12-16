import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  ChatModuleError,
  type ChatInputKind,
  type ChatModule,
  type ChatProjectRefRequest,
  type ChatRecord,
  type ChatSettingsUpdate,
  type ChatTitleSource,
  type ChatTopicGroupScope,
  MAX_ATTACHMENT_BYTES,
  contentTypeForFilename
} from '@sidera/chat';
import {
  isExecutionPermissionMode,
  type ExecutionPermissionMode,
  type ModelSelection,
  type ThinkingSelection
} from '@sidera/runtime';

import type { UiEventBus } from '../cli/ui-events.js';
import {
  REMOTE_AUTH_REQUIRED_ERROR,
  getRequestAccessContext,
  isRequestDeviceAuthorized,
  remoteOrLocalBoundaryError,
  trackRemoteDeviceStream
} from '../remote-access/index.js';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ChatModuleError('invalid_request', 'Request body must be a JSON object.');
  }
  return body as Record<string, unknown>;
}
function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ChatModuleError('invalid_request', `'${field}' must be a non-empty string.`);
  }
  return value;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function uuid(value: unknown, field: string): string {
  const text = string(value, field);
  if (!UUID.test(text)) {
    throw new ChatModuleError('invalid_request', `'${field}' must be a UUID.`);
  }
  return text;
}
function headerString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

function textValue(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ChatModuleError('invalid_request', "'text' must be a string.");
  }
  return value;
}
function optionalString(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : string(value, field);
}
function integer(value: unknown, field: string, fallback?: number): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new ChatModuleError('invalid_request', `'${field}' must be a non-negative integer.`);
  }
  return Number(value);
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ChatModuleError('invalid_request', "'expectedRevision' must be a positive integer.");
  }
  return value;
}
function assertKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) {
      throw new ChatModuleError('invalid_request', `Request contains unknown field '${key}'.`);
    }
  }
}
function model(value: unknown): ModelSelection | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ChatModuleError('invalid_request', "'model' must be an object or null.");
  }
  const raw = value as Record<string, unknown>;
  assertKeys(raw, ['providerId', 'modelId', 'variant']);
  return {
    providerId: string(raw.providerId, 'model.providerId'),
    modelId: string(raw.modelId, 'model.modelId'),
    ...(raw.variant === undefined ? {} : { variant: string(raw.variant, 'model.variant') })
  };
}
function thinking(value: unknown): ThinkingSelection | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ChatModuleError('invalid_request', "'thinking' must be an object or null.");
  }
  const raw = value as Record<string, unknown>;
  assertKeys(raw, ['variant']);
  return { variant: string(raw.variant, 'thinking.variant') };
}
function permissionMode(
  value: unknown,
  allowNull: false
): ExecutionPermissionMode | undefined;
function permissionMode(
  value: unknown,
  allowNull: true
): ExecutionPermissionMode | null | undefined;
function permissionMode(
  value: unknown,
  allowNull: boolean
): ExecutionPermissionMode | null | undefined {
  if (value === undefined) return undefined;
  if (allowNull && value === null) return null;
  if (!isExecutionPermissionMode(value)) {
    throw new ChatModuleError(
      'invalid_request',
      "'permissionMode' must be one of 'full-access', 'auto', 'accept-edits', 'plan', or 'inherit'."
    );
  }
  return value;
}

export function chatErrorStatus(error: ChatModuleError): number {
  if (error.reasonCode === 'attachment_too_large') return 413;
  if (error.reasonCode === 'workspace_unauthorized' || error.reasonCode === 'project_not_authorized') {
    return 403;
  }
  switch (error.code) {
    case 'chat_not_found':
    case 'input_not_found':
      return 404;
    case 'input_conflict':
    case 'revision_conflict':
    case 'operation_conflict':
    case 'chat_busy':
    case 'chat_archived':
    case 'chat_not_archived':
    case 'chat_not_runnable':
    case 'input_not_editable':
    case 'queue_paused':
    case 'same_role':
    case 'role_not_runnable':
    case 'runtime_incompatible':
      return 409;
    case 'role_not_found':
      return 404;
    case 'feature_unavailable':
      return 501;
    case 'chat_unavailable':
    case 'chat_closed':
      return 503;
    default:
      return 400;
  }
}

export function sendChatError(reply: FastifyReply, error: ChatModuleError): FastifyReply {
  reply.code(chatErrorStatus(error));
  return reply.send({
    error: error.reasonCode ?? error.code,
    message: error.message
  });
}

function sendEvent(raw: NodeJS.WritableStream, record: ChatRecord): void {
  raw.write(`id: ${record.sequence}\ndata: ${JSON.stringify(record)}\n\n`);
}

export function registerChatAttachmentUploadParser(app: FastifyInstance): void {
  app.addContentTypeParser(
    'application/octet-stream',
    { bodyLimit: MAX_ATTACHMENT_BYTES + 1 },
    (_request, payload, done) => done(null, payload)
  );
}

function optionalNullableLabel(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new ChatModuleError('invalid_request', `'${field}' must be a string or null.`);
  }
  return value;
}

function optionalTitleSource(value: unknown): ChatTitleSource | undefined {
  if (value === undefined) return undefined;
  if (
    value === 'default' ||
    value === 'auto_initial' ||
    value === 'auto_summary' ||
    value === 'explicit'
  ) {
    return value;
  }
  throw new ChatModuleError(
    'invalid_request',
    "'titleSource' must be 'default', 'auto_initial', 'auto_summary', or 'explicit'."
  );
}

function normalizeDirForPrefixMatch(dir: string): string {
  const resolved = path.resolve(dir);
  let target = resolved;
  try {
    target = realpathSync(resolved);
  } catch {
    // Non-existent path falls back to path.resolve.
  }
  return target.length > 1 ? target.replace(/[\\/]+$/, '') : target;
}

function matchesAnyDirectoryPrefix(chatDir: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    if (chatDir === root) return true;
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (chatDir.startsWith(prefix)) return true;
  }
  return false;
}

export interface RegisterChatRoutesOptions {
  readonly uiEvents?: UiEventBus;
  readonly resolveRepoWorktreeDirectories?: (directory: string) => Promise<readonly string[]>;
  readonly resolveDirectoryGitBranch?: (directory: string) => Promise<string | null>;
  readonly onHumanMessageSubmitted?: (input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly text: string;
  }) => void | Promise<void>;
}

export function registerChatRoutes(
  app: FastifyInstance,
  chat: ChatModule,
  options: RegisterChatRoutesOptions = {}
): void {
  const service = chat.service;
  const uiEvents = options.uiEvents;

  app.post('/api/chats', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, [
      'roleId',
      'directory',
      'title',
      'titleSource',
      'topic',
      'subtopic',
      'permissionMode',
      'parentChatId'
    ]);
    const initialPermissionMode = permissionMode(body.permissionMode, false);
    const titleSource = optionalTitleSource(body.titleSource);
    const topic = body.topic === undefined ? undefined : string(body.topic, 'topic');
    const subtopic = body.subtopic === undefined ? undefined : string(body.subtopic, 'subtopic');
    const created = await service.create({
      roleId: string(body.roleId, 'roleId'),
      ...(body.directory === undefined
        ? {}
        : { directory: string(body.directory, 'directory') }),
      ...(body.title === undefined ? {} : { title: string(body.title, 'title') }),
      ...(titleSource === undefined ? {} : { titleSource }),
      ...(topic === undefined ? {} : { topic }),
      ...(subtopic === undefined ? {} : { subtopic }),
      ...(body.parentChatId === undefined
        ? {}
        : { parentChatId: uuid(body.parentChatId, 'parentChatId') }),
      ...(initialPermissionMode === undefined ? {} : { permissionMode: initialPermissionMode })
    });
    uiEvents?.publish({ type: 'chats.changed', chatId: created.chatId, reason: 'created' });
    reply.code(201);
    return { data: created };
  });

  app.get('/api/chats', async (request) => {
    const query = request.query as Record<string, unknown>;
    return {
      data: await service.list({ includeArchived: query.includeArchived === '1' })
    };
  });

  app.get('/api/chats/search', async (request) => {
    const query = request.query as Record<string, unknown>;
    const q = typeof query.q === 'string' ? query.q : '';
    const limit = integer(query.limit, 'limit');
    return {
      data: {
        hits: await service.search({
          query: q,
          ...(limit === undefined ? {} : { limit })
        })
      }
    };
  });

  app.post('/api/chats/topics/rename', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, [
      'scope',
      'chatIds',
      'projectDirectory',
      'directory',
      'directories',
      'fromTopic',
      'fromSubtopic',
      'fromValue',
      'toTopic',
      'toSubtopic',
      'toValue',
      'branch',
      'includeArchived'
    ]);
    if (body.scope !== 'topic' && body.scope !== 'subtopic') {
      throw new ChatModuleError('invalid_request', "'scope' must be 'topic' or 'subtopic'.");
    }
    const scope: ChatTopicGroupScope = body.scope;
    const rawTo =
      body.toValue !== undefined
        ? body.toValue
        : scope === 'topic'
          ? body.toTopic
          : body.toSubtopic;
    if (rawTo === undefined) {
      throw new ChatModuleError(
        'invalid_request',
        `'${scope === 'topic' ? 'toTopic' : 'toSubtopic'}' (or 'toValue') is required.`
      );
    }
    const toValue = optionalNullableLabel(rawTo, 'toValue')!;
    const rawFrom =
      body.fromValue !== undefined
        ? body.fromValue
        : scope === 'topic'
          ? body.fromTopic
          : body.fromSubtopic;
    const fromValue = optionalNullableLabel(rawFrom, 'fromValue');

    let chatIds: string[] | undefined;
    if (body.chatIds !== undefined) {
      if (!Array.isArray(body.chatIds)) {
        throw new ChatModuleError('invalid_request', "'chatIds' must be an array of UUIDs.");
      }
      chatIds = body.chatIds.map((entry) => uuid(entry, 'chatIds'));
    }

    const rawDir = body.directory !== undefined ? body.directory : body.projectDirectory;
    if (rawDir !== undefined && rawDir !== null && (typeof rawDir !== 'string' || rawDir.trim() === '')) {
      throw new ChatModuleError('invalid_request', "'directory' must be a non-empty string or null.");
    }
    const directory =
      rawDir === undefined ? undefined : rawDir === null ? null : rawDir.trim();

    let directories: string[] | undefined;
    if (body.directories !== undefined) {
      if (!Array.isArray(body.directories)) {
        throw new ChatModuleError('invalid_request', "'directories' must be an array of strings.");
      }
      directories = body.directories.map((entry) => string(entry, 'directories').trim());
    } else if (
      typeof directory === 'string' &&
      options.resolveRepoWorktreeDirectories !== undefined
    ) {
      directories = [...(await options.resolveRepoWorktreeDirectories(directory))];
    }

    const branchFilter =
      body.branch === undefined ? undefined : string(body.branch, 'branch').trim();
    if (branchFilter !== undefined && chatIds === undefined && options.resolveDirectoryGitBranch !== undefined) {
      const allChats = await service.list({ includeArchived: body.includeArchived === true });
      const normalizedRoots =
        directories !== undefined && directories.length > 0
          ? [...new Set(directories.map(normalizeDirForPrefixMatch))]
          : typeof directory === 'string'
            ? [normalizeDirForPrefixMatch(directory)]
            : undefined;
      const matchedIds: string[] = [];
      for (const candidate of allChats) {
        if (candidate.directory === undefined) continue;
        if (
          normalizedRoots !== undefined &&
          !matchesAnyDirectoryPrefix(normalizeDirForPrefixMatch(candidate.directory), normalizedRoots)
        ) {
          continue;
        }
        const currentBranch = await options.resolveDirectoryGitBranch(candidate.directory);
        if (currentBranch === branchFilter) {
          matchedIds.push(candidate.chatId);
        }
      }
      chatIds = matchedIds;
    }

    const useExpandedDirectories = directories !== undefined && directories.length > 0;
    const receipt = await service.renameTopicGroup({
      scope,
      ...(chatIds === undefined ? {} : { chatIds }),
      ...(useExpandedDirectories
        ? { directories }
        : directory === undefined
          ? {}
          : { directory }),
      ...(fromValue === undefined ? {} : { fromValue }),
      toValue,
      ...(body.includeArchived === true ? { includeArchived: true } : {})
    });
    return { data: receipt };
  });

  app.get('/api/chats/:chatId', async (request) => ({
    data: await service.read(string((request.params as { chatId?: string }).chatId, 'chatId'))
  }));

  app.patch('/api/chats/:chatId', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['expectedRevision', 'title', 'topic', 'subtopic']);
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const expectedRevision =
      body.expectedRevision === undefined ? undefined : revision(body.expectedRevision);
    const hasTopicChange = body.topic !== undefined || body.subtopic !== undefined;
    if (!hasTopicChange) {
      const updated = await service.rename(chatId, {
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        title: string(body.title, 'title')
      });
      uiEvents?.publish({ type: 'chats.changed', chatId, reason: 'renamed' });
      return { data: updated };
    }
    const updated = await service.updateMetadata(chatId, {
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(body.title === undefined ? {} : { title: string(body.title, 'title') }),
      ...(body.topic === undefined ? {} : { topic: optionalNullableLabel(body.topic, 'topic') }),
      ...(body.subtopic === undefined
        ? {}
        : { subtopic: optionalNullableLabel(body.subtopic, 'subtopic') })
    });
    uiEvents?.publish({ type: 'chats.changed', chatId, reason: 'metadata_updated' });
    return { data: updated };
  });

  app.post('/api/chats/:chatId/summarize-title', async (request) => {
    if (request.body !== undefined) {
      const body = bodyObject(request.body);
      assertKeys(body, []);
    }
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const receipt = await service.summarizeTitle(chatId);
    if (receipt.changed) {
      uiEvents?.publish({ type: 'chats.changed', chatId, reason: 'auto_title_summary' });
    }
    return { data: receipt };
  });

  app.post('/api/chats/:chatId/pin', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['pinned']);
    if (typeof body.pinned !== 'boolean') {
      throw new ChatModuleError('invalid_request', "'pinned' must be a boolean.", 'invalid_request');
    }
    return {
      data: await service.setPinned(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        { pinned: body.pinned }
      )
    };
  });

  app.post('/api/chats/:chatId/unarchive', async (request) => {
    const body = request.body === undefined ? {} : bodyObject(request.body);
    assertKeys(body, ['expectedRevision']);
    return {
      data: await service.unarchive(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        body.expectedRevision === undefined
          ? {}
          : { expectedRevision: revision(body.expectedRevision) }
      )
    };
  });

  app.delete('/api/chats/:chatId', async (request) => {
    const body = request.body === undefined ? {} : bodyObject(request.body);
    assertKeys(body, ['expectedRevision']);
    return {
      data: await service.deleteArchived(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        body.expectedRevision === undefined
          ? {}
          : { expectedRevision: revision(body.expectedRevision) }
      )
    };
  });

  app.post('/api/chats/:chatId/archive', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['expectedRevision']);
    return {
      data: await service.archive(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        { expectedRevision: revision(body.expectedRevision) }
      )
    };
  });

  const switchRoleHandler = async (request: { body: unknown; params: unknown }) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['operationId', 'expectedRevision', 'roleId']);
    return {
      data: await service.switchRole(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        {
          operationId: string(body.operationId, 'operationId'),
          expectedRevision: revision(body.expectedRevision),
          roleId: string(body.roleId, 'roleId')
        }
      )
    };
  };
  app.post('/api/chats/:chatId/role', switchRoleHandler);
  app.post('/api/chats/:chatId/switch-role', switchRoleHandler);

  app.post('/api/chats/:chatId/directory', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['operationId', 'directory']);
    return {
      data: await service.setDirectory(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        {
          operationId: uuid(body.operationId, 'operationId'),
          directory: string(body.directory, 'directory')
        }
      )
    };
  });

  app.post('/api/chats/:chatId/context-restart', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, [
      'operationId',
      'expectedRevision',
      'expectedNativeSessionRef',
      'expectedDirectory',
      'unavailableInputId'
    ]);
    const reference = body.expectedNativeSessionRef;
    if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) {
      throw new ChatModuleError(
        'invalid_request',
        "'expectedNativeSessionRef' must be an object.",
        'invalid_request'
      );
    }
    const rawReference = reference as Record<string, unknown>;
    assertKeys(rawReference, ['runtimeId', 'sessionId']);
    return {
      data: await service.restartContext(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        {
          operationId: uuid(body.operationId, 'operationId'),
          expectedRevision: revision(body.expectedRevision),
          expectedNativeSessionRef: {
            runtimeId: uuid(rawReference.runtimeId, 'expectedNativeSessionRef.runtimeId'),
            sessionId: string(rawReference.sessionId, 'expectedNativeSessionRef.sessionId')
          },
          expectedDirectory: string(body.expectedDirectory, 'expectedDirectory'),
          unavailableInputId: uuid(body.unavailableInputId, 'unavailableInputId')
        }
      )
    };
  });

  app.post('/api/chats/:chatId/inputs', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['inputId', 'kind', 'text', 'projectRefs', 'attachmentIds']);
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const inputId = string(body.inputId, 'inputId');
    const kind = string(body.kind, 'kind') as ChatInputKind;
    const text = textValue(body.text);
    const receipt = await service.submit(chatId, {
      inputId,
      kind,
      text,
      ...(body.projectRefs === undefined ? {} : { projectRefs: body.projectRefs as readonly ChatProjectRefRequest[] }),
      ...(body.attachmentIds === undefined
        ? {}
        : { attachmentIds: body.attachmentIds as readonly string[] })
    });
    if (
      receipt.status === 'accepted' &&
      kind === 'message' &&
      !text.trimStart().startsWith('<sidera_dispatch_wakeup') &&
      options.onHumanMessageSubmitted !== undefined
    ) {
      try {
        await options.onHumanMessageSubmitted({ chatId, inputId, text });
      } catch {
        // Presence and pass-through audit hooks must never fail an accepted chat input.
      }
    }
    reply.code(202);
    return { data: receipt };
  });

  app.post('/api/chats/:chatId/local-commands', async (request) => {
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (key !== 'commandId' && key !== 'text') {
        throw new ChatModuleError(
          'invalid_request',
          'The request contains unsupported fields.',
          'invalid_request'
        );
      }
    }
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    return {
      data: await service.runLocalCommand(chatId, {
        commandId: string(body.commandId, 'commandId'),
        text: textValue(body.text)
      })
    };
  });

  app.post('/api/chats/:chatId/shell-commands', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['commandId', 'command', 'timeoutMs']);
    if (body.timeoutMs !== undefined && typeof body.timeoutMs !== 'number') {
      throw new ChatModuleError(
        'invalid_request',
        "'timeoutMs' must be a number.",
        'shell_command_invalid'
      );
    }
    return {
      data: await service.runShellCommand(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        {
          commandId: uuid(body.commandId, 'commandId'),
          command: textValue(body.command),
          ...(body.timeoutMs === undefined ? {} : { timeoutMs: body.timeoutMs })
        }
      )
    };
  });

  app.post('/api/chats/:chatId/attachments', async (request, reply) => {
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const contentType = headerString(request.headers['content-type']);
    if (!contentType.toLowerCase().startsWith('application/octet-stream')) {
      return reply.code(415).send({
        error: 'octet_stream_required',
        message: 'Attachment uploads must use application/octet-stream.'
      });
    }
    const clientUploadId = headerString(request.headers['x-client-upload-id']);
    const rawFilename = headerString(request.headers['x-filename']);
    let filename: string;
    try {
      filename = decodeURIComponent(rawFilename);
    } catch {
      throw new ChatModuleError(
        'invalid_request',
        "'X-Filename' must be percent-encoded UTF-8.",
        'attachment_filename_invalid'
      );
    }
    const body = request.body as AsyncIterable<Uint8Array> | undefined;
    if (body === undefined || typeof body[Symbol.asyncIterator] !== 'function') {
      throw new ChatModuleError(
        'invalid_request',
        'Attachment body must be an octet stream.',
        'attachment_invalid'
      );
    }
    const attachment = await service.stageAttachment(chatId, {
      clientUploadId,
      filename,
      contentType: contentTypeForFilename(filename),
      body
    });
    reply.code(201);
    return { data: attachment };
  });

  app.get('/api/chats/:chatId/attachments', async (request) => {
    const query = request.query as Record<string, unknown>;
    return {
      data: await service.readAttachment(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        string(query.clientUploadId, 'clientUploadId')
      )
    };
  });

  app.get('/api/chats/:chatId/inputs', async (request) => {
    const query = request.query as Record<string, unknown>;
    return {
      data: await service.inputs(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        {
          ...(query.afterOrder === undefined
            ? {}
            : { afterOrder: integer(query.afterOrder, 'afterOrder')! }),
          ...(query.limit === undefined ? {} : { limit: integer(query.limit, 'limit')! })
        }
      )
    };
  });

  app.get('/api/chats/:chatId/project-context', async (request) => ({
    data: await service.projectContext(
      string((request.params as { chatId?: string }).chatId, 'chatId')
    )
  }));

  app.get('/api/chats/:chatId/directory-suggestions', async (request, reply) => {
    const boundary = remoteOrLocalBoundaryError(request);
    if (boundary !== null) {
      return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
    }
    reply.header('cache-control', 'no-store');
    reply.header('pragma', 'no-cache');
    return {
      data: await service.directorySuggestions(
        string((request.params as { chatId?: string }).chatId, 'chatId')
      )
    };
  });

  app.get('/api/chats/:chatId/inputs/:inputId', async (request) => ({
    data: await service.readInput(
      string((request.params as { chatId?: string }).chatId, 'chatId'),
      string((request.params as { inputId?: string }).inputId, 'inputId')
    )
  }));

  app.patch('/api/chats/:chatId/inputs/:inputId', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['expectedRevision', 'text', 'projectRefs', 'attachmentIds']);
    return {
      data: await service.editPending(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        string((request.params as { inputId?: string }).inputId, 'inputId'),
        {
          expectedRevision: revision(body.expectedRevision),
          text: textValue(body.text),
          ...(body.projectRefs === undefined ? {} : { projectRefs: body.projectRefs as readonly ChatProjectRefRequest[] }),
          ...(body.attachmentIds === undefined
            ? {}
            : { attachmentIds: body.attachmentIds as readonly string[] })
        }
      )
    };
  });

  app.post('/api/chats/:chatId/inputs/:inputId/withdraw', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['expectedRevision']);
    return {
      data: await service.withdraw(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        string((request.params as { inputId?: string }).inputId, 'inputId'),
        { expectedRevision: revision(body.expectedRevision) }
      )
    };
  });

  app.post('/api/chats/:chatId/inputs/:inputId/retry', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['inputId']);
    const receipt = await service.retry(
      string((request.params as { chatId?: string }).chatId, 'chatId'),
      string((request.params as { inputId?: string }).inputId, 'inputId'),
      { inputId: string(body.inputId, 'inputId') }
    );
    reply.code(202);
    return { data: receipt };
  });

  app.post('/api/chats/:chatId/stop', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['operationId']);
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const receipt = await service.stop(chatId, {
      operationId: string(body.operationId, 'operationId')
    });
    uiEvents?.publish({ type: 'chats.changed', chatId, reason: 'interrupted' });
    reply.code(202);
    return { data: receipt };
  });

  app.post(
    '/api/chats/:chatId/inputs/:inputId/interrupt-and-send',
    async (request, reply) => {
      const body = bodyObject(request.body);
      assertKeys(body, ['operationId', 'expectedCurrentInputId']);
      const receipt = await service.interruptAndSend(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        string((request.params as { inputId?: string }).inputId, 'inputId'),
        {
          operationId: string(body.operationId, 'operationId'),
          expectedCurrentInputId: string(
            body.expectedCurrentInputId,
            'expectedCurrentInputId'
          )
        }
      );
      reply.code(202);
      return { data: receipt };
    }
  );

  app.post('/api/chats/:chatId/approvals/:requestId/reply', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, [
      'operationId',
      'executionId',
      'expectedCurrentInputId',
      'decision'
    ]);
    const decision = string(body.decision, 'decision');
    if (decision !== 'once' && decision !== 'reject' && decision !== 'always') {
      throw new ChatModuleError(
        'invalid_request',
        "'decision' must be once or reject.",
        'invalid_request'
      );
    }
    const receipt = await service.replyApproval(
      string((request.params as { chatId?: string }).chatId, 'chatId'),
      string((request.params as { requestId?: string }).requestId, 'requestId'),
      {
        operationId: string(body.operationId, 'operationId'),
        executionId: string(body.executionId, 'executionId'),
        expectedCurrentInputId: string(
          body.expectedCurrentInputId,
          'expectedCurrentInputId'
        ),
        decision: decision as 'once' | 'reject'
      }
    );
    reply.code(202);
    return { data: receipt };
  });

  app.post('/api/chats/:chatId/resume', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['operationId']);
    if (body.operationId !== undefined) {
      uuid(body.operationId, 'operationId');
    }
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const summary = await service.resumeQueue(chatId);
    uiEvents?.publish({ type: 'chats.changed', chatId, reason: 'resumed' });
    return { data: summary };
  });

  app.get('/api/chats/:chatId/settings', async (request) => {
    const summary = await service.read(
      string((request.params as { chatId?: string }).chatId, 'chatId')
    );
    return { data: { settings: summary.settings, revision: summary.revision } };
  });

  app.put('/api/chats/:chatId/settings', async (request) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['expectedRevision', 'model', 'thinking', 'permissionMode']);
    const update: ChatSettingsUpdate = {
      expectedRevision: revision(body.expectedRevision),
      ...(body.model === undefined ? {} : { model: model(body.model) }),
      ...(body.thinking === undefined ? {} : { thinking: thinking(body.thinking) }),
      ...(body.permissionMode === undefined
        ? {}
        : { permissionMode: permissionMode(body.permissionMode, true) })
    };
    return {
      data: await service.updateSettings(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        update
      )
    };
  });

  app.post('/api/chats/:chatId/compact', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body, ['operationId']);
    const receipt = await service.compact(
      uuid((request.params as { chatId?: string }).chatId, 'chatId'),
      { operationId: uuid(body.operationId, 'operationId') }
    );
    if (receipt.status === 'unconfirmed') {
      reply.code(409);
      return {
        error: receipt.reasonCode ?? 'compaction_unconfirmed',
        message: 'Manual context compaction outcome is unconfirmed.',
        data: receipt
      };
    }
    return { data: receipt };
  });

  app.get(
    '/api/chats/:chatId/executions/:executionId/turn-snapshot',
    { exposeHeadRoute: false },
    async (request, reply) => {
      const boundary = remoteOrLocalBoundaryError(request);
      if (boundary !== null) {
        return reply.code(boundary.statusCode).send({ error: boundary.code, message: boundary.message });
      }
      reply.header('cache-control', 'no-store');
      reply.header('pragma', 'no-cache');
      if (Object.keys(request.query as Record<string, unknown>).length > 0) {
        throw new ChatModuleError(
          'invalid_request',
          'Turn snapshot does not accept query overrides.'
        );
      }
      const params = request.params as { chatId?: string; executionId?: string };
      return {
        data: await service.turnSnapshot(
          uuid(params.chatId, 'chatId'),
          uuid(params.executionId, 'executionId')
        )
      };
    }
  );

  app.get('/api/chats/:chatId/records', async (request) => {
    const query = request.query as Record<string, unknown>;
    return {
      data: await service.records(
        string((request.params as { chatId?: string }).chatId, 'chatId'),
        integer(query.after, 'after', 0)!,
        integer(query.limit, 'limit', 200)!
      )
    };
  });

  app.post('/api/chats/:chatId/reconcile', async (request) => {
    if (request.body !== undefined) {
      const body = bodyObject(request.body);
      assertKeys(body, []);
    }
    return {
      data: await service.reconcile(
        string((request.params as { chatId?: string }).chatId, 'chatId')
      )
    };
  });

  app.get('/api/chats/:chatId/events', async (request, reply) => {
    const chatId = string((request.params as { chatId?: string }).chatId, 'chatId');
    const query = request.query as Record<string, unknown>;
    const lastEventId = request.headers['last-event-id'];
    const after = Math.max(
      integer(query.after, 'after', 0)!,
      typeof lastEventId === 'string' && /^[0-9]+$/.test(lastEventId)
        ? Number(lastEventId)
        : 0
    );
    // Read once before hijacking so a missing chat still maps to normal HTTP 404.
    await service.read(chatId);
    if (
      getRequestAccessContext(request)?.authMode === 'paired_device' &&
      !isRequestDeviceAuthorized(request)
    ) {
      return reply.code(401).send(REMOTE_AUTH_REQUIRED_ERROR);
    }
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      pragma: 'no-cache',
      connection: 'keep-alive'
    });
    raw.flushHeaders?.();
    if (!raw.writableEnded) {
      raw.write('retry: 2500\n\n: connected\n\n');
    }
    let last = after;
    let closed = false;
    let replaying = true;
    const pending: ChatRecord[] = [];
    let unsubscribe: () => void = () => undefined;
    let untrackRemoteStream: () => void = () => undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const send = (record: ChatRecord): void => {
      if (closed || raw.writableEnded || record.sequence <= last) return;
      last = record.sequence;
      sendEvent(raw, record);
    };
    const emit = (record: ChatRecord): void => {
      if (replaying) pending.push(record);
      else send(record);
    };
    const finish = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      unsubscribe();
      untrackRemoteStream();
      try {
        if (!raw.writableEnded) raw.end();
      } catch {
        // already closed
      }
      resolveDone();
    };
    unsubscribe = service.subscribeRecords(chatId, emit, finish);
    request.raw.on('close', finish);
    request.raw.on('aborted', finish);
    if (request.raw.destroyed) {
      finish();
    }
    if (!closed) {
      heartbeat = setInterval(() => {
        if (closed || raw.writableEnded) {
          finish();
          return;
        }
        raw.write(': keep-alive\n\n');
      }, 15_000);
      heartbeat.unref?.();
      untrackRemoteStream = trackRemoteDeviceStream(request, finish);
    }
    if (closed) {
      await done;
      return;
    }
    try {
      let cursor = after;
      while (!closed) {
        const page = await service.records(chatId, cursor, 200);
        if (closed) break;
        for (const record of page.records) emit(record);
        cursor = page.nextSequence;
        if (!page.hasMore) break;
      }
    } catch {
      finish();
    }
    replaying = false;
    if (!closed) {
      for (const record of pending.sort((left, right) => left.sequence - right.sequence)) {
        send(record);
      }
    }
    await done;
  });
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  LOCAL_OWNER_REQUIRED_ERROR,
  getRequestAccessContext,
  remoteOrLocalBoundaryError,
  trackRemoteDeviceStream
} from '../remote-access/index.js';
import { isFederatedInternalForwardRequest } from '../remote-access/manager.js';
import { WorkspaceInspectorError } from '../workspace-inspector.js';
import type { PeerTransferJobDto, PeerTransferService } from './fast-transfer.js';
import { PeerTransferError } from './join-codec.js';
import {
  buildAttachmentDisposition,
  decodeFilenameHeader,
  isSafeInlineImageMime,
  parseSafeRelativePath,
  resolveChatUploadDownloadTarget,
  resolveWorkspaceDownloadTarget,
  openRegularFileStreamNoFollow,
  receiveWorkspaceUpload
} from './streaming-upload.js';
import { createTarGzStream } from './tar-stream.js';

const STREAM_CONTENT_TYPE = 'application/x-sidera-stream';
const STREAM_BODY_LIMIT = 10 * 1024 * 1024 * 1024;
const peerTransferServices = new WeakMap<FastifyInstance, PeerTransferService>();

export function getPeerTransferService(
  app: FastifyInstance
): PeerTransferService | undefined {
  return peerTransferServices.get(app);
}

function headerSingle(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

function mediaTypeOf(request: FastifyRequest): string {
  return headerSingle(request.headers['content-type'])
    .toLowerCase()
    .split(';', 1)[0]!
    .trim();
}

function setNoStore(reply: FastifyReply): void {
  reply.header('cache-control', 'no-store, no-transform');
  reply.header('pragma', 'no-cache');
}

function parseContentLength(request: FastifyRequest): number | undefined {
  const raw = headerSingle(request.headers['content-length']).trim();
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseExpectedBytesHeader(request: FastifyRequest): number | undefined {
  const raw = headerSingle(request.headers['x-expected-bytes']).trim();
  if (raw === '') return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new PeerTransferError(
      400,
      'invalid_request',
      "'X-Expected-Bytes' must be a non-negative integer."
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new PeerTransferError(
      400,
      'invalid_request',
      "'X-Expected-Bytes' must be a non-negative integer."
    );
  }
  return value;
}

function trackRequestAbort(
  request: FastifyRequest,
  extraSignals: readonly AbortSignal[] = []
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  const onAborted = (): void => abort();
  const onClose = (): void => {
    if (request.raw.complete !== true) abort();
  };
  const extraListeners: Array<{ readonly signal: AbortSignal; readonly listener: () => void }> = [];
  request.raw.once('aborted', onAborted);
  request.raw.once('close', onClose);
  for (const signal of extraSignals) {
    if (signal.aborted) {
      abort();
      continue;
    }
    const listener = (): void => abort();
    signal.addEventListener('abort', listener, { once: true });
    extraListeners.push({ signal, listener });
  }
  return {
    signal: controller.signal,
    cleanup(): void {
      request.raw.off('aborted', onAborted);
      request.raw.off('close', onClose);
      for (const entry of extraListeners) {
        entry.signal.removeEventListener('abort', entry.listener);
      }
    }
  };
}

function sendStreamRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply {
  const incomplete = request.raw.complete !== true;
  if (incomplete) {
    reply.header('connection', 'close');
  }
  const response = sendPeerTransferError(reply, error);
  if (incomplete) {
    const cleanupResidual = (): void => {
      setImmediate(() => {
        if (!request.raw.destroyed) {
          try {
            request.raw.destroy();
          } catch {
            // Ignore residual stream destroy failures.
          }
        }
      }).unref?.();
    };
    if (reply.raw.writableFinished) cleanupResidual();
    else reply.raw.once('finish', cleanupResidual);
  }
  return response;
}

function asPlainObject(value: unknown, message = 'Request body must be a JSON object.'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PeerTransferError(400, 'invalid_request', message);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
  label = 'Request'
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) {
      throw new PeerTransferError(
        400,
        'invalid_request',
        `${label} contains unknown field '${key}'.`
      );
    }
  }
}

function optionalStringField(
  value: unknown,
  field: string
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new PeerTransferError(400, 'invalid_request', `'${field}' must be a string.`);
  }
  return value;
}

export function sendPeerTransferError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof PeerTransferError) {
    return reply.code(error.statusCode).send({
      error: error.code,
      message: error.message,
      ...(error.details ?? {})
    });
  }
  if (error instanceof WorkspaceInspectorError) {
    if (
      error.code === 'project_not_authorized' ||
      error.code === 'workspace_symlink_refused' ||
      error.status === 403
    ) {
      return reply.code(403).send({ error: 'project_not_authorized', message: error.message });
    }
    return reply.code(error.status).send({ error: error.code, message: error.message });
  }
  const code = (error as { code?: string }).code;
  if (code === 'chat_not_found') {
    return reply.code(404).send({ error: 'chat_not_found', message: 'Chat not found.' });
  }
  if (code === 'ENOENT') {
    return reply
      .code(404)
      .send({ error: 'workspace_path_not_found', message: 'Requested path does not exist.' });
  }
  throw error;
}

function isAsyncIterableBody(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function'
  );
}

function parseInlineQuery(raw: unknown): boolean {
  return raw === '1' || raw === 'true';
}

function parseOverwriteQuery(raw: unknown): boolean {
  if (raw === undefined || raw === '0' || raw === 'false' || raw === '') return false;
  if (raw === '1' || raw === 'true') return true;
  throw new PeerTransferError(400, 'invalid_request', "'overwrite' must be '1' or '0'.");
}

function parseQueryRecord(request: FastifyRequest): Record<string, unknown> {
  const query = request.query;
  if (typeof query !== 'object' || query === null) return {};
  return query as Record<string, unknown>;
}

function requireStreamContentType(request: FastifyRequest): void {
  if (mediaTypeOf(request) !== STREAM_CONTENT_TYPE) {
    throw new PeerTransferError(
      415,
      'stream_content_type_required',
      `Streaming uploads require Content-Type: ${STREAM_CONTENT_TYPE}.`
    );
  }
}

function sendFileHeaders(
  reply: FastifyReply,
  input: {
    readonly filename: string;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly inlineRequested: boolean;
    readonly inlineAllowed: boolean;
  }
): void {
  setNoStore(reply);
  reply.header('content-type', input.contentType);
  reply.header('content-length', String(input.sizeBytes));
  reply.header('x-content-type-options', 'nosniff');
  if (input.inlineRequested && input.inlineAllowed && isSafeInlineImageMime(input.contentType)) {
    reply.header('content-disposition', 'inline');
  } else {
    reply.header('content-disposition', buildAttachmentDisposition(input.filename));
  }
}

export function registerPeerTransferRoutes(
  app: FastifyInstance,
  service: PeerTransferService
): void {
  peerTransferServices.set(app, service);
  const deps = service.deps;

  if (!app.hasContentTypeParser(STREAM_CONTENT_TYPE)) {
    app.addContentTypeParser(
      STREAM_CONTENT_TYPE,
      { bodyLimit: STREAM_BODY_LIMIT },
      (_request, payload, done) => {
        done(null, payload);
      }
    );
  }

  const activeSseCleanups = new Set<() => void>();
  app.addHook('onClose', async () => {
    for (const cleanup of [...activeSseCleanups]) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup failures during shutdown.
      }
    }
    activeSseCleanups.clear();
    service.close();
  });

  // ---------------------------------------------------------------------------
  // Join / peer-machine pairing
  // ---------------------------------------------------------------------------
  app.post('/api/peer-transfer/join/mint-code', async (request, reply) => {
    setNoStore(reply);
    try {
      const rawBody = request.body ?? {};
      const body = asPlainObject(rawBody);
      assertAllowedKeys(body, ['labelHint']);
      const labelHint = optionalStringField(body.labelHint, 'labelHint');
      const result = service.mintJoinCode(labelHint === undefined ? {} : { labelHint });
      reply.code(201);
      return { data: result };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.post('/api/peer-transfer/join/accept-code', async (request, reply) => {
    setNoStore(reply);
    try {
      const body = asPlainObject(request.body);
      assertAllowedKeys(body, ['joinCode', 'machineLabel']);
      const result = await service.acceptJoinCode({
        joinCode: body.joinCode,
        ...(body.machineLabel === undefined ? {} : { machineLabel: body.machineLabel })
      });
      return {
        data: {
          connectedUrl: result.connectedUrl,
          peerLabel: result.peerLabel,
          status: result.status
        }
      };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.post('/api/peer-transfer/join/ssh', async (request, reply) => {
    setNoStore(reply);
    const ctx = getRequestAccessContext(request);
    const hostHeader = headerSingle(request.headers.host).trim().toLowerCase();
    // Cross-machine federation forwarding injects requests with a bare
    // `Host: 127.0.0.1` loopback header (no port); reject those as remote calls.
    const looksFederatedForwarded = hostHeader === '127.0.0.1';
    if (
      ctx?.authMode !== 'local_loopback' ||
      isFederatedInternalForwardRequest(request) ||
      looksFederatedForwarded
    ) {
      return reply.code(403).send(LOCAL_OWNER_REQUIRED_ERROR);
    }
    try {
      const body = asPlainObject(request.body);
      assertAllowedKeys(body, ['sshHost', 'remotePort', 'labelHint']);
      const result = await service.sshJoin({
        sshHost: body.sshHost,
        ...(body.remotePort === undefined ? {} : { remotePort: body.remotePort }),
        ...(body.labelHint === undefined ? {} : { labelHint: body.labelHint })
      });
      return { data: result };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  // ---------------------------------------------------------------------------
  // Chat / workspace streaming uploads and downloads
  // ---------------------------------------------------------------------------
  const handleWorkspaceUpload = async (request: FastifyRequest, reply: FastifyReply) => {
    setNoStore(reply);
    let abortTracking: { readonly signal: AbortSignal; readonly cleanup: () => void } | undefined;
    try {
      requireStreamContentType(request);
      if (!isAsyncIterableBody(request.body)) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          'Streaming upload body must be an application/x-sidera-stream payload.'
        );
      }
      const query = parseQueryRecord(request);
      for (const key of Object.keys(query)) {
        if (key !== 'targetSubdir' && key !== 'overwrite') {
          throw new PeerTransferError(
            400,
            'invalid_request',
            `Query contains unknown parameter '${key}'.`
          );
        }
      }
      const chatId = (request.params as { chatId?: string }).chatId;
      abortTracking = trackRequestAbort(request);
      const result = await receiveWorkspaceUpload(
        {
          dataDir: deps.dataDir,
          chat: deps.chat,
          workspaceRoots: deps.workspaceRoots
        },
        {
          chatId: chatId ?? '',
          rawFilenameHeader:
            typeof request.headers['x-filename'] === 'string'
              ? request.headers['x-filename']
              : undefined,
          clientMime:
            typeof request.headers['x-client-mime'] === 'string'
              ? request.headers['x-client-mime']
              : undefined,
          rawTargetSubdir: query.targetSubdir,
          overwrite: parseOverwriteQuery(query.overwrite),
          stream: request.body,
          contentLength: parseContentLength(request),
          expectedBytes: parseExpectedBytesHeader(request),
          signal: abortTracking.signal,
          chunkIdleTimeoutMs: service.uploadIdleTimeoutMs
        }
      );
      reply.code(201);
      return { data: result };
    } catch (error) {
      return sendStreamRouteError(request, reply, error);
    } finally {
      abortTracking?.cleanup();
    }
  };

  app.post(
    '/api/chats/:chatId/workspace-uploads',
    { bodyLimit: STREAM_BODY_LIMIT },
    handleWorkspaceUpload
  );

  // Exact, higher-priority route for federation-proxied streaming workspace
  // uploads. Unlike the generic tunnel proxy, this owns request abort
  // propagation and remote ticket cleanup.
  const handleProxiedWorkspaceUpload = async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    setNoStore(reply);
    let abortTracking: { readonly signal: AbortSignal; readonly cleanup: () => void } | undefined;
    try {
      const boundary = remoteOrLocalBoundaryError(request);
      if (boundary !== null) {
        return reply
          .code(boundary.statusCode)
          .send({ error: boundary.code, message: boundary.message });
      }
      requireStreamContentType(request);
      if (!isAsyncIterableBody(request.body)) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          'Streaming upload body must be an application/x-sidera-stream payload.'
        );
      }
      const query = parseQueryRecord(request);
      for (const key of Object.keys(query)) {
        if (key !== 'targetSubdir' && key !== 'overwrite') {
          throw new PeerTransferError(
            400,
            'invalid_request',
            `Query contains unknown parameter '${key}'.`
          );
        }
      }
      const params = request.params as { machineId?: string; chatId?: string };
      const machineId = (params.machineId ?? '').trim();
      const chatId = params.chatId ?? '';
      if (machineId === '' || chatId === '') {
        throw new PeerTransferError(400, 'invalid_request', "'machineId' and 'chatId' are required.");
      }
      let targetSubdir: string | undefined;
      if (query.targetSubdir !== undefined) {
        if (typeof query.targetSubdir !== 'string') {
          throw new PeerTransferError(
            400,
            'invalid_upload_path',
            "'targetSubdir' must be a string."
          );
        }
        if (query.targetSubdir !== '') {
          parseSafeRelativePath(query.targetSubdir, { code: 'invalid_upload_path' });
        }
        targetSubdir = query.targetSubdir;
      }
      const rawFilenameHeader =
        typeof request.headers['x-filename'] === 'string'
          ? request.headers['x-filename']
          : undefined;
      const filename = decodeFilenameHeader(rawFilenameHeader);
      const overwrite = parseOverwriteQuery(query.overwrite);
      const contentLength = parseContentLength(request);
      const expectedHeader = parseExpectedBytesHeader(request);
      const clientMime =
        typeof request.headers['x-client-mime'] === 'string'
          ? request.headers['x-client-mime']
          : undefined;
      abortTracking = trackRequestAbort(request);
      const selfId = deps.federation.getStatus().self.machineId;
      if (machineId === selfId) {
        const result = await receiveWorkspaceUpload(
          {
            dataDir: deps.dataDir,
            chat: deps.chat,
            workspaceRoots: deps.workspaceRoots
          },
          {
            chatId,
            rawFilenameHeader,
            ...(clientMime === undefined ? {} : { clientMime }),
            rawTargetSubdir: targetSubdir,
            overwrite,
            stream: request.body,
            contentLength,
            expectedBytes: expectedHeader,
            signal: abortTracking.signal,
            chunkIdleTimeoutMs: service.uploadIdleTimeoutMs
          }
        );
        reply.code(201);
        return { data: result };
      }
      const result = await service.forwardWorkspaceUpload({
        targetMachineId: machineId,
        chatId,
        targetSubdir,
        overwrite,
        filename,
        ...(clientMime === undefined ? {} : { clientMime }),
        contentLength,
        expectedBytes: expectedHeader ?? contentLength,
        stream: request.body,
        signal: abortTracking.signal
      });
      reply.code(201);
      return { data: result };
    } catch (error) {
      return sendStreamRouteError(request, reply, error);
    } finally {
      abortTracking?.cleanup();
    }
  };

  app.post(
    '/api/m/:machineId/chats/:chatId/workspace-uploads',
    { bodyLimit: STREAM_BODY_LIMIT },
    handleProxiedWorkspaceUpload
  );

  app.get('/api/chats/:chatId/workspace-download', async (request, reply) => {
    setNoStore(reply);
    try {
      const query = parseQueryRecord(request);
      const inlineRequested = parseInlineQuery(query.inline);
      if (
        query.archive !== undefined &&
        query.archive !== 'tar.gz' &&
        query.archive !== ''
      ) {
        throw new PeerTransferError(400, 'invalid_request', "'archive' must be 'tar.gz'.");
      }
      const target = await resolveWorkspaceDownloadTarget(
        {
          dataDir: deps.dataDir,
          chat: deps.chat,
          workspaceRoots: deps.workspaceRoots
        },
        (request.params as { chatId?: string }).chatId,
        query.path
      );
      if (target.kind === 'directory') {
        reply.header('content-type', 'application/gzip');
        reply.header('x-content-type-options', 'nosniff');
        reply.header(
          'content-disposition',
          buildAttachmentDisposition(`${target.dirName}.tar.gz`)
        );
        return reply.send(createTarGzStream(target.dirPath, { includeRoot: true }));
      }
      const { stream, sizeBytes } = openRegularFileStreamNoFollow(target.filePath);
      sendFileHeaders(reply, {
        filename: target.filename,
        contentType: target.contentType,
        sizeBytes,
        inlineRequested,
        inlineAllowed: target.inlineAllowed
      });
      return reply.send(stream);
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.get(
    '/api/chats/:chatId/chat-uploads/:date/:filename',
    async (request, reply) => {
      setNoStore(reply);
      try {
        const params = request.params as {
          chatId?: string;
          date?: string;
          filename?: string;
        };
        const query = parseQueryRecord(request);
        const target = await resolveChatUploadDownloadTarget(
          {
            dataDir: deps.dataDir,
            chat: deps.chat,
            workspaceRoots: deps.workspaceRoots
          },
          params.chatId,
          params.date,
          params.filename
        );
        const { stream, sizeBytes } = openRegularFileStreamNoFollow(target.filePath);
        sendFileHeaders(reply, {
          filename: target.filename,
          contentType: target.contentType,
          sizeBytes,
          inlineRequested: parseInlineQuery(query.inline),
          inlineAllowed: target.inlineAllowed
        });
        return reply.send(stream);
      } catch (error) {
        return sendPeerTransferError(reply, error);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // Fast single-pass peer transfer
  // ---------------------------------------------------------------------------
  app.post('/api/peer-transfer/mint-receive-ticket', async (request, reply) => {
    setNoStore(reply);
    try {
      const body = asPlainObject(request.body);
      assertAllowedKeys(body, [
        'placement',
        'targetDirectory',
        'targetRelativePath',
        'archive',
        'filename'
      ]);
      const ticket = service.mintReceiveTicket({
        placement: body.placement,
        ...(body.targetDirectory === undefined
          ? {}
          : { targetDirectory: body.targetDirectory }),
        ...(body.targetRelativePath === undefined
          ? {}
          : { targetRelativePath: body.targetRelativePath }),
        ...(body.archive === undefined ? {} : { archive: body.archive }),
        ...(body.filename === undefined ? {} : { filename: body.filename })
      });
      return {
        ticketId: ticket.ticketId,
        ticketSecret: ticket.ticketSecret,
        endpoints: ticket.endpoints
      };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.post('/api/peer-transfer/mint-workspace-upload-ticket', async (request, reply) => {
    setNoStore(reply);
    try {
      const body = asPlainObject(request.body);
      assertAllowedKeys(body, [
        'chatId',
        'targetSubdir',
        'overwrite',
        'filename',
        'expectedBytes'
      ]);
      const ticket = await service.mintWorkspaceUploadTicket({
        chatId: body.chatId,
        ...(body.targetSubdir === undefined ? {} : { targetSubdir: body.targetSubdir }),
        ...(body.overwrite === undefined ? {} : { overwrite: body.overwrite }),
        filename: body.filename,
        ...(body.expectedBytes === undefined ? {} : { expectedBytes: body.expectedBytes })
      });
      return {
        ticketId: ticket.ticketId,
        ticketSecret: ticket.ticketSecret,
        endpoints: ticket.endpoints
      };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.post('/api/peer-transfer/abort-workspace-upload-ticket', async (request, reply) => {
    setNoStore(reply);
    try {
      const body = asPlainObject(request.body);
      assertAllowedKeys(body, ['ticketId', 'ticketSecret']);
      const result = service.abortWorkspaceUploadTicket({
        ticketId: body.ticketId,
        ticketSecret: body.ticketSecret
      });
      return { data: { ticketId: result.ticketId, aborted: true } };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.put(
    '/api/peer-transfer/p2p-workspace-upload',
    { bodyLimit: STREAM_BODY_LIMIT },
    async (request, reply) => {
      setNoStore(reply);
      let abortTracking: { readonly signal: AbortSignal; readonly cleanup: () => void } | undefined;
      try {
        requireStreamContentType(request);
        if (!isAsyncIterableBody(request.body)) {
          throw new PeerTransferError(
            400,
            'invalid_request',
            'Streaming upload body must be an application/x-sidera-stream payload.'
          );
        }
        const expectedHeader = parseExpectedBytesHeader(request);
        const ticket = service.consumeWorkspaceUploadTicket(
          headerSingle(request.headers.authorization)
        );
        abortTracking = trackRequestAbort(request, [ticket.abort.signal]);
        const clientMime =
          typeof request.headers['x-client-mime'] === 'string'
            ? request.headers['x-client-mime']
            : undefined;
        const result = await receiveWorkspaceUpload(
          {
            dataDir: deps.dataDir,
            chat: deps.chat,
            workspaceRoots: deps.workspaceRoots
          },
          {
            chatId: ticket.chatId,
            rawFilenameHeader: encodeURIComponent(ticket.filename),
            ...(clientMime === undefined ? {} : { clientMime }),
            rawTargetSubdir: ticket.targetSubdir,
            overwrite: ticket.overwrite,
            stream: request.body,
            contentLength: parseContentLength(request),
            expectedBytes: expectedHeader ?? ticket.expectedBytes,
            signal: abortTracking.signal,
            chunkIdleTimeoutMs: service.uploadIdleTimeoutMs
          }
        );
        service.completeWorkspaceUploadTicket(ticket.ticketId);
        reply.code(201);
        return { data: result };
      } catch (error) {
        return sendStreamRouteError(request, reply, error);
      } finally {
        abortTracking?.cleanup();
      }
    }
  );

  const handleReceiveStream = async (request: FastifyRequest, reply: FastifyReply) => {
    setNoStore(reply);
    try {
      requireStreamContentType(request);
      if (!isAsyncIterableBody(request.body)) {
        throw new PeerTransferError(
          400,
          'invalid_request',
          'Streaming receive body must be an application/x-sidera-stream payload.'
        );
      }
      // Consume the one-time ticket synchronously before any await so concurrent
      // replays observe `p2p_ticket_replayed` deterministically.
      const ticket = service.consumeReceiveTicket(
        headerSingle(request.headers.authorization)
      );
      const outcome = await service.receiveTicketStream(ticket, request.body);
      return { data: outcome };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  };

  app.put(
    '/api/peer-transfer/p2p-stream',
    { bodyLimit: STREAM_BODY_LIMIT },
    handleReceiveStream
  );
  app.put(
    '/api/peer-transfer/relay-stream',
    { bodyLimit: STREAM_BODY_LIMIT },
    handleReceiveStream
  );

  const handleSendTransfer = async (request: FastifyRequest, reply: FastifyReply) => {
    setNoStore(reply);
    try {
      const job = await service.sendTransfer(request.body);
      reply.code(201);
      return { data: { job } };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  };

  app.post('/api/peer-transfer/send', handleSendTransfer);
  app.post('/api/cli/peer-transfer/send', handleSendTransfer);

  app.post(
    '/api/peer-transfer/upload-to-machine',
    { bodyLimit: STREAM_BODY_LIMIT },
    async (request, reply) => {
      setNoStore(reply);
      try {
        requireStreamContentType(request);
        if (!isAsyncIterableBody(request.body)) {
          throw new PeerTransferError(
            400,
            'invalid_request',
            'Upload body must be an application/x-sidera-stream payload.'
          );
        }
        const query = parseQueryRecord(request);
        for (const key of Object.keys(query)) {
          if (
            key !== 'targetMachineId' &&
            key !== 'confirmRelay' &&
            key !== 'placement' &&
            key !== 'targetDirectory' &&
            key !== 'targetRelativePath'
          ) {
            throw new PeerTransferError(
              400,
              'invalid_request',
              `Query contains unknown parameter '${key}'.`
            );
          }
        }
        const job = await service.uploadToMachine({
          targetMachineId: query.targetMachineId,
          confirmRelay: query.confirmRelay,
          placement: query.placement,
          targetDirectory: query.targetDirectory,
          targetRelativePath: query.targetRelativePath,
          rawFilenameHeader:
            typeof request.headers['x-filename'] === 'string'
              ? request.headers['x-filename']
              : undefined,
          contentLength: parseContentLength(request),
          stream: request.body
        });
        reply.code(201);
        return { data: { job } };
      } catch (error) {
        return sendStreamRouteError(request, reply, error);
      }
    }
  );

  app.get('/api/peer-transfer/jobs', async (_request, reply) => {
    setNoStore(reply);
    return { data: { jobs: service.listJobs() } };
  });

  app.post('/api/peer-transfer/jobs/:jobId/cancel', async (request, reply) => {
    setNoStore(reply);
    try {
      const jobId = (request.params as { jobId?: string }).jobId ?? '';
      if (jobId.trim() === '') {
        throw new PeerTransferError(400, 'invalid_request', "'jobId' is required.");
      }
      const job = service.cancelJob(jobId);
      return { data: { job } };
    } catch (error) {
      return sendPeerTransferError(reply, error);
    }
  });

  app.get('/api/peer-transfer/events', async (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      pragma: 'no-cache',
      connection: 'keep-alive'
    });
    raw.write('retry: 3000\n\n: connected\n\n');

    let closed = false;
    let dirty = new Map<string, PeerTransferJobDto>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let unsubscribe: () => void = () => undefined;
    let untrackRemoteStream: () => void = () => undefined;
    let resolveDone: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const flush = (): void => {
      flushTimer = undefined;
      if (closed || raw.writableEnded) return;
      const entries = [...dirty.values()];
      dirty = new Map();
      for (const job of entries) {
        if (closed || raw.writableEnded) break;
        raw.write(`event: job.updated\ndata: ${JSON.stringify(job)}\n\n`);
      }
    };

    const scheduleFlush = (): void => {
      if (closed || flushTimer !== undefined) return;
      flushTimer = setTimeout(flush, 200);
      flushTimer.unref?.();
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      activeSseCleanups.delete(cleanup);
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      unsubscribe();
      untrackRemoteStream();
      if (!raw.writableEnded) raw.end();
      resolveDone();
    };

    activeSseCleanups.add(cleanup);
    unsubscribe = service.subscribe((job) => {
      if (closed || raw.writableEnded) return;
      dirty.set(job.jobId, job);
      scheduleFlush();
    });
    heartbeat = setInterval(() => {
      if (closed || raw.writableEnded) {
        cleanup();
        return;
      }
      raw.write(': keepalive\n\n');
    }, 15_000);
    heartbeat.unref?.();

    request.raw.on('close', cleanup);
    request.raw.on('aborted', cleanup);
    if (!closed) {
      untrackRemoteStream = trackRemoteDeviceStream(request, cleanup);
    }
    await done;
  });
}

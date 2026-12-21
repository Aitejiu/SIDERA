import http from 'node:http';
import https from 'node:https';
import { PassThrough, Readable } from 'node:stream';
import type { FederationProxyRequest, FederationProxyResponse } from '../../shared/federation-ports.js';

const MAX_FRAME_LINE_BYTES = 1024 * 1024;
const MAX_BODY_CHUNK = 64 * 1024;

type TunnelHandler = (
  request: FederationProxyRequest
) => Promise<FederationProxyResponse>;

function encodeFrame(frame: Record<string, unknown>): string {
  return `${JSON.stringify(frame)}\n`;
}

function writeSocket(socket: NodeJS.WritableStream, data: string): boolean {
  try {
    return socket.write(data);
  } catch {
    return false;
  }
}

export async function requestBaseUrl(
  baseUrl: string,
  requestPath: string,
  options: {
    readonly method: string;
    readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
    readonly body?: Buffer | string | Readable | null;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }
): Promise<FederationProxyResponse> {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const url = new URL(requestPath.startsWith('/') ? requestPath : `/${requestPath}`, `${normalizedBase}/`);
  const client = url.protocol === 'https:' ? https : http;
  const timeoutMs = options.timeoutMs ?? 1500;
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'upgrade'
    ) {
      continue;
    }
    headers[key] = value;
  }
  if (options.body !== undefined && options.body !== null && headers['content-length'] === undefined) {
    if (typeof options.body === 'string' || Buffer.isBuffer(options.body)) {
      headers['content-length'] = String(
        Buffer.isBuffer(options.body) ? options.body.length : Buffer.byteLength(options.body, 'utf8')
      );
    }
  }
  return new Promise<FederationProxyResponse>((resolve, reject) => {
    let settled = false;
    const request = client.request(
      url,
      {
        method: options.method.toUpperCase(),
        headers
      },
      (response) => {
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (signalListener !== null && options.signal) {
          options.signal.removeEventListener('abort', signalListener);
        }
        resolve({
          statusCode: response.statusCode ?? 502,
          headers: response.headers,
          body: response
        });
      }
    );
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (signalListener !== null && options.signal) {
        options.signal.removeEventListener('abort', signalListener);
      }
      request.destroy();
      reject(error);
    };
    const timer: ReturnType<typeof setTimeout> | null =
      timeoutMs > 0
        ? setTimeout(() => {
            fail(new Error(`Peer request timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
    const signalListener: (() => void) | null = options.signal
      ? () => {
          fail(new Error('Peer request aborted'));
        }
      : null;
    if (options.signal && signalListener) {
      if (options.signal.aborted) {
        fail(new Error('Peer request aborted'));
        return;
      }
      options.signal.addEventListener('abort', signalListener, { once: true });
    }
    request.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
    request.on('close', () => {
      if (timer !== null && !settled) clearTimeout(timer);
    });
    const body = options.body;
    if (body === undefined || body === null) {
      request.end();
      return;
    }
    if (typeof body === 'string' || Buffer.isBuffer(body)) {
      request.end(body);
      return;
    }
    body.on('error', (error) => {
      request.destroy(error);
    });
    body.pipe(request);
  });
}

interface PendingOutgoing {
  readonly resolveHead: (response: FederationProxyResponse) => void;
  readonly rejectHead: (error: Error) => void;
  stream?: PassThrough;
  headResolved: boolean;
}

export class TunnelConnection {
  readonly remoteMachineId: string;
  readonly remotePeerToken: string;
  private readonly socket: NodeJS.WritableStream & { destroy?: () => void; end?: () => void };
  private readonly handler: TunnelHandler;
  private readonly pending = new Map<number, PendingOutgoing>();
  private readonly incomingBodies = new Map<number, PassThrough>();
  private readonly activeResponses = new Map<number, Readable>();
  private nextId = 1;
  private lineBuffer = '';
  private closed = false;

  constructor(options: {
    readonly socket: NodeJS.WritableStream & { destroy?: () => void; end?: () => void };
    readonly remoteMachineId: string;
    readonly remotePeerToken: string;
    readonly handler: TunnelHandler;
  }) {
    this.socket = options.socket;
    this.remoteMachineId = options.remoteMachineId;
    this.remotePeerToken = options.remotePeerToken;
    this.handler = options.handler;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  handleChunk(chunk: Buffer | string): void {
    if (this.closed) return;
    this.lineBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline = this.lineBuffer.indexOf('\n');
    while (newline !== -1) {
      const rawLine = this.lineBuffer.slice(0, newline);
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (rawLine.length > MAX_FRAME_LINE_BYTES) {
        this.close();
        return;
      }
      const line = rawLine.trim();
      if (line.length > 0) {
        try {
          const frame = JSON.parse(line) as Record<string, unknown>;
          this.handleFrame(frame);
        } catch {
          // Ignore malformed frame lines from a misbehaving peer.
        }
      }
      newline = this.lineBuffer.indexOf('\n');
    }
    if (this.lineBuffer.length > MAX_FRAME_LINE_BYTES) {
      this.close();
    }
  }

  private handleFrame(frame: Record<string, unknown>): void {
    const type = typeof frame.type === 'string' ? frame.type : '';
    const id = typeof frame.id === 'number' && Number.isFinite(frame.id) ? Math.floor(frame.id) : -1;
    if (type === 'req' && id >= 0) {
      const method = typeof frame.method === 'string' ? frame.method : 'GET';
      const path = typeof frame.path === 'string' ? frame.path : '/';
      const headers =
        frame.headers && typeof frame.headers === 'object' && !Array.isArray(frame.headers)
          ? (frame.headers as Record<string, string | string[] | undefined>)
          : {};
      const body = new PassThrough();
      this.incomingBodies.set(id, body);
      void (async () => {
        try {
          const response = await this.handler({
            method,
            path,
            headers,
            body,
            timeoutMs: 30_000
          });
          const responseBody = response.body;
          this.activeResponses.set(id, responseBody);
          const cleanupResponse = (): void => {
            if (this.activeResponses.get(id) === responseBody) {
              this.activeResponses.delete(id);
            }
          };
          this.writeFrame({
            type: 'res',
            id,
            status: response.statusCode,
            headers: response.headers
          });
          responseBody.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            this.writeBodyChunks('res_body', id, buffer);
          });
          responseBody.once('end', () => {
            cleanupResponse();
            this.writeFrame({ type: 'res_end', id });
          });
          responseBody.once('error', (error: Error) => {
            cleanupResponse();
            this.writeFrame({ type: 'res_error', id, message: error.message });
          });
          responseBody.once('close', cleanupResponse);
        } catch (error) {
          this.writeFrame({
            type: 'res_error',
            id,
            message: error instanceof Error ? error.message : String(error)
          });
        } finally {
          this.incomingBodies.delete(id);
        }
      })();
      return;
    }
    if (type === 'req_body' && id >= 0) {
      const body = this.incomingBodies.get(id);
      if (body && typeof frame.data === 'string') {
        body.write(Buffer.from(frame.data, 'base64'));
      }
      return;
    }
    if (type === 'req_end' && id >= 0) {
      const body = this.incomingBodies.get(id);
      body?.end();
      return;
    }
    if (type === 'req_cancel' && id >= 0) {
      const body = this.incomingBodies.get(id);
      if (body) {
        body.destroy(new Error('Peer cancelled tunnel request'));
        this.incomingBodies.delete(id);
      }
      const responseBody = this.activeResponses.get(id);
      if (responseBody) {
        responseBody.destroy(new Error('Peer cancelled tunnel request'));
        this.activeResponses.delete(id);
      }
      return;
    }
    if (type === 'res' && id >= 0) {
      const pending = this.pending.get(id);
      if (!pending) return;
      const stream = new PassThrough();
      pending.stream = stream;
      pending.headResolved = true;
      const headers =
        frame.headers && typeof frame.headers === 'object' && !Array.isArray(frame.headers)
          ? (frame.headers as Record<string, string | string[] | undefined>)
          : {};
      pending.resolveHead({
        statusCode: typeof frame.status === 'number' ? frame.status : 502,
        headers,
        body: stream
      });
      return;
    }
    if (type === 'res_body' && id >= 0) {
      const pending = this.pending.get(id);
      if (pending?.stream && typeof frame.data === 'string') {
        pending.stream.write(Buffer.from(frame.data, 'base64'));
      }
      return;
    }
    if (type === 'res_end' && id >= 0) {
      const pending = this.pending.get(id);
      pending?.stream?.end();
      this.pending.delete(id);
      return;
    }
    if (type === 'res_error' && id >= 0) {
      const pending = this.pending.get(id);
      if (!pending) return;
      const error = new Error(
        typeof frame.message === 'string' ? frame.message : 'Peer tunnel request failed'
      );
      if (pending.headResolved) {
        pending.stream?.destroy(error);
      } else {
        pending.rejectHead(error);
      }
      this.pending.delete(id);
    }
  }

  private writeFrame(frame: Record<string, unknown>): void {
    if (this.closed) return;
    writeSocket(this.socket, encodeFrame(frame));
  }

  private writeBodyChunks(type: 'req_body' | 'res_body', id: number, buffer: Buffer): void {
    for (let offset = 0; offset < buffer.length; offset += MAX_BODY_CHUNK) {
      const chunk = buffer.subarray(offset, Math.min(offset + MAX_BODY_CHUNK, buffer.length));
      this.writeFrame({ type, id, data: chunk.toString('base64') });
    }
  }

  sendRequest(request: {
    readonly path: string;
    readonly method: string;
    readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
    readonly body?: Buffer | string | Readable | null;
    readonly signal?: AbortSignal;
  }): Promise<FederationProxyResponse> {
    if (this.closed) return Promise.reject(new Error('Federation tunnel is closed'));
    const id = this.nextId++;
    const headers: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding' ||
        lower === 'upgrade'
      ) {
        continue;
      }
      headers[key] = value;
    }
    const headPromise = new Promise<FederationProxyResponse>((resolveHead, rejectHead) => {
      const pending: PendingOutgoing = {
        headResolved: false,
        resolveHead: (response) => {
          pending.headResolved = true;
          if (request.signal) {
            if (request.signal.aborted) {
              response.body.destroy(new Error('Peer request aborted'));
            } else {
              request.signal.addEventListener(
                'abort',
                () => response.body.destroy(new Error('Peer request aborted')),
                { once: true }
              );
            }
          }
          resolveHead(response);
        },
        rejectHead
      };
      this.pending.set(id, pending);
    });
    const failPending = (error: Error): void => {
      const pending = this.pending.get(id);
      if (!pending) return;
      if (pending.headResolved) pending.stream?.destroy(error);
      else pending.rejectHead(error);
      this.pending.delete(id);
    };
    try {
      this.writeFrame({
        type: 'req',
        id,
        method: request.method.toUpperCase(),
        path: request.path,
        headers
      });
      const body = request.body;
      if (body === undefined || body === null) {
        this.writeFrame({ type: 'req_end', id });
      } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        this.writeBodyChunks('req_body', id, buffer);
        this.writeFrame({ type: 'req_end', id });
      } else {
        void (async () => {
          try {
            for await (const chunk of body) {
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
              this.writeBodyChunks('req_body', id, buffer);
            }
            this.writeFrame({ type: 'req_end', id });
          } catch {
            this.writeFrame({ type: 'req_end', id });
          }
        })();
      }
    } catch (error) {
      failPending(error instanceof Error ? error : new Error(String(error)));
    }
    if (request.signal) {
      const onAbort = (): void => {
        this.writeFrame({ type: 'req_cancel', id });
        failPending(new Error('Peer request aborted'));
      };
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener('abort', onAbort, { once: true });
    }
    return headPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      const error = new Error('Federation tunnel closed');
      if (pending.headResolved) pending.stream?.destroy(error);
      else pending.rejectHead(error);
    }
    this.pending.clear();
    for (const body of this.incomingBodies.values()) body.destroy();
    this.incomingBodies.clear();
    for (const responseBody of this.activeResponses.values()) {
      responseBody.destroy(new Error('Federation tunnel closed'));
    }
    this.activeResponses.clear();
    try {
      this.socket.destroy?.();
    } catch {
      // Ignore socket close failures.
    }
  }
}

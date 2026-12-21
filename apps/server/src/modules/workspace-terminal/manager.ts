import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AllowedWorkspaceRootsPort } from '../../shared/allowed-roots.js';
import {
  badRequest,
  conflict,
  forbidden,
  notFound
} from '../../shared/http-errors.js';
import type { SseStream } from '../../shared/sse.js';
import type { TerminalChatLookupPort } from '../../shared/terminal-ports.js';
import {
  createBracketedPasteTracker,
  createDefaultPtySpawner,
  resolveDefaultShell,
  sanitizeTerminalEnv,
  type PtyExitEvent,
  type PtyProcessHandle,
  type PtySpawner
} from './pty-bridge.js';

export interface WorkspaceTerminalManagerOptions {
  readonly chatLookup: TerminalChatLookupPort;
  readonly allowedRoots: AllowedWorkspaceRootsPort;
  readonly ptySpawner?: PtySpawner;
  readonly ringBufferBytes?: number;
  readonly maxTerminalsPerChat?: number;
  readonly maxActiveTerminals?: number;
  readonly exitKillDelayMs?: number;
  readonly shell?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface WorkspaceTerminalSummary {
  readonly terminalId: string;
  readonly id: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: 'running' | 'exited';
  readonly running: boolean;
  readonly exited: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly pid: number | null;
  readonly createdAt: string;
  readonly exitedAt: string | null;
  readonly earliestSeq: number;
  readonly latestSeq: number;
}

interface OutputChunk {
  readonly seq: number;
  readonly data: string;
  readonly bytes: number;
}

interface TerminalRecord {
  readonly id: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  readonly createdAt: string;
  cols: number;
  rows: number;
  handle: PtyProcessHandle;
  status: 'running' | 'exited';
  exitCode: number | null;
  signal: string | null;
  exitedAt: string | null;
  seq: number;
  chunks: OutputChunk[];
  ringBytes: number;
  hasTrimmed: boolean;
  pendingOutput: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  clients: Set<SseStream>;
  paste: ReturnType<typeof createBracketedPasteTracker>;
  closing: boolean;
  closingPromise: Promise<void> | null;
  exitWaiters: Array<() => void>;
}

export interface TerminalInputResult {
  readonly ok: true;
  readonly terminalId: string;
  readonly seq: number;
  readonly bytes: number;
}

export interface TerminalResizeResult {
  readonly ok: true;
  readonly terminalId: string;
  readonly cols: number;
  readonly rows: number;
}

const MICRO_BATCH_MS = 4;
const DEFAULT_RING_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PER_CHAT = 8;
const DEFAULT_MAX_ACTIVE = 32;
const DEFAULT_EXIT_KILL_DELAY_MS = 400;
const MAX_INPUT_BYTES = 256 * 1024;

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function trimTailToBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let start = buffer.length - maxBytes;
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start += 1;
  return buffer.subarray(start).toString('utf8');
}

function parseDimension(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  label: string
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export interface WorkspaceTerminalManager {
  resolveDirectory(chatId: string): Promise<string>;
  assertChatExists(chatId: string): Promise<void>;
  assertTerminalExists(terminalId: string): void;
  listTerminals(chatId: string): Promise<readonly WorkspaceTerminalSummary[]>;
  createTerminal(
    chatId: string,
    options?: {
      readonly cols?: unknown;
      readonly rows?: unknown;
      readonly title?: unknown;
    }
  ): Promise<WorkspaceTerminalSummary>;
  attachClient(
    terminalId: string,
    afterSeq: number,
    stream: SseStream
  ): () => void;
  input(
    terminalId: string,
    data: unknown,
    repairBracketedPaste: boolean
  ): TerminalInputResult;
  resize(terminalId: string, cols: unknown, rows: unknown): TerminalResizeResult;
  close(terminalId: string): Promise<{ readonly closed: true; readonly terminalId: string }>;
  dispose(): Promise<void>;
}

export function createWorkspaceTerminalManager(
  options: WorkspaceTerminalManagerOptions
): WorkspaceTerminalManager {
  const { chatLookup, allowedRoots } = options;
  const spawner = options.ptySpawner ?? createDefaultPtySpawner();
  const ringBufferBytes = Math.max(
    1,
    options.ringBufferBytes ?? DEFAULT_RING_BUFFER_BYTES
  );
  const maxPerChat = options.maxTerminalsPerChat ?? DEFAULT_MAX_PER_CHAT;
  const maxActive = options.maxActiveTerminals ?? DEFAULT_MAX_ACTIVE;
  const exitKillDelayMs = options.exitKillDelayMs ?? DEFAULT_EXIT_KILL_DELAY_MS;
  const baseEnv = options.env ?? process.env;
  const records = new Map<string, TerminalRecord>();
  let disposePromise: Promise<void> | null = null;

  const earliestSeqOf = (record: TerminalRecord): number => {
    if (record.seq === 0) return 0;
    return record.chunks[0]?.seq ?? record.seq + 1;
  };

  const toSummary = (record: TerminalRecord): WorkspaceTerminalSummary => ({
    terminalId: record.id,
    id: record.id,
    chatId: record.chatId,
    title: record.title,
    cwd: record.cwd,
    shell: record.shell,
    cols: record.cols,
    rows: record.rows,
    status: record.status,
    running: record.status === 'running',
    exited: record.status === 'exited',
    exitCode: record.exitCode,
    signal: record.signal,
    pid: typeof record.handle.pid === 'number' ? record.handle.pid : null,
    createdAt: record.createdAt,
    exitedAt: record.exitedAt,
    earliestSeq: earliestSeqOf(record),
    latestSeq: record.seq
  });

  const broadcast = (record: TerminalRecord, event: Record<string, unknown>): void => {
    const kind = typeof event.kind === 'string' ? event.kind : 'output';
    const seq = typeof event.seq === 'number' ? event.seq : record.seq;
    const payload = {
      ...event,
      type: kind,
      cols: record.cols,
      rows: record.rows
    };
    for (const client of [...record.clients]) {
      if (client.closed) {
        record.clients.delete(client);
        continue;
      }
      client.send(payload, { event: kind, id: seq });
    }
  };

  const closeClients = (record: TerminalRecord): void => {
    for (const client of [...record.clients]) {
      try {
        client.close();
      } catch {
        // Best-effort SSE cleanup.
      }
    }
    record.clients.clear();
  };

  const trimRing = (record: TerminalRecord): void => {
    while (record.ringBytes > ringBufferBytes && record.chunks.length > 1) {
      const removed = record.chunks.shift();
      if (!removed) break;
      record.ringBytes -= removed.bytes;
      record.hasTrimmed = true;
    }
    if (record.ringBytes > ringBufferBytes && record.chunks.length === 1) {
      const only = record.chunks[0]!;
      const truncatedData = trimTailToBytes(only.data, ringBufferBytes);
      const truncatedBytes = Buffer.byteLength(truncatedData, 'utf8');
      if (truncatedBytes !== only.bytes || truncatedData !== only.data) {
        record.hasTrimmed = true;
        record.chunks[0] = { seq: only.seq, data: truncatedData, bytes: truncatedBytes };
        record.ringBytes = truncatedBytes;
      }
    }
  };

  const flushOutput = (record: TerminalRecord): void => {
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }
    if (record.pendingOutput.length === 0) return;
    const data = record.pendingOutput;
    record.pendingOutput = '';
    record.seq += 1;
    const seq = record.seq;
    const bytes = Buffer.byteLength(data, 'utf8');
    record.chunks.push({ seq, data, bytes });
    record.ringBytes += bytes;
    trimRing(record);
    broadcast(record, {
      seq,
      kind: 'output',
      terminalId: record.id,
      chatId: record.chatId,
      data,
      timestamp: new Date().toISOString()
    });
  };

  const appendOutput = (record: TerminalRecord, chunk: Buffer | string): void => {
    if (record.status !== 'running') return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (text.length === 0) return;
    record.pendingOutput += text;
    if (record.flushTimer === null) {
      record.flushTimer = setTimeout(() => {
        record.flushTimer = null;
        flushOutput(record);
      }, MICRO_BATCH_MS);
    }
  };

  const finalizeExit = (record: TerminalRecord, event: PtyExitEvent): void => {
    if (record.status === 'exited') return;
    flushOutput(record);
    record.status = 'exited';
    record.exitCode = event.code;
    record.signal = event.signal;
    record.exitedAt = new Date().toISOString();
    broadcast(record, {
      seq: record.seq,
      kind: 'exit',
      terminalId: record.id,
      chatId: record.chatId,
      exitCode: record.exitCode,
      signal: record.signal,
      exitedAt: record.exitedAt,
      terminal: toSummary(record),
      timestamp: record.exitedAt
    });
    for (const waiter of record.exitWaiters.splice(0)) {
      try {
        waiter();
      } catch {
        // Waiters resolve close lifecycle only.
      }
    }
  };

  const resolveDirectory = async (chatId: string): Promise<string> => {
    const chat = await chatLookup.lookupChat(chatId);
    if (!chat.exists) {
      throw notFound(`Chat session not found: ${chatId}`, 'chat_not_found');
    }
    if (chat.unbound || !chat.cwd) {
      throw conflict(
        'Chat has no bound workspace directory for interactive terminals',
        'chat_directory_missing'
      );
    }
    if (chat.cwd.includes('\0')) {
      throw badRequest('Chat workspace directory must not contain NUL bytes');
    }
    const cwdAbs = path.resolve(chat.cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwdAbs);
    } catch {
      throw conflict(
        'Chat workspace directory no longer exists',
        'chat_directory_missing'
      );
    }
    if (!stat.isDirectory()) {
      throw conflict(
        'Chat workspace directory is not a directory',
        'chat_directory_missing'
      );
    }
    if (!allowedRoots.isAllowedRoot(cwdAbs)) {
      throw forbidden('Workspace directory is not allowed', 'root_not_allowed');
    }
    let realCwd: string;
    try {
      realCwd = fs.realpathSync(cwdAbs);
    } catch {
      throw conflict(
        'Chat workspace directory cannot be resolved',
        'chat_directory_missing'
      );
    }
    const realAllowed = allowedRoots.listRoots().some((registered) => {
      try {
        return isInside(realCwd, fs.realpathSync(registered));
      } catch {
        return isInside(realCwd, path.resolve(registered));
      }
    });
    if (!realAllowed) {
      throw forbidden(
        'Chat workspace directory resolves outside allowed workspace roots',
        'root_not_allowed'
      );
    }
    return realCwd;
  };

  const listTerminals = async (
    chatId: string
  ): Promise<readonly WorkspaceTerminalSummary[]> => {
    const chat = await chatLookup.lookupChat(chatId);
    if (!chat.exists) {
      throw notFound(`Chat session not found: ${chatId}`, 'chat_not_found');
    }
    return [...records.values()]
      .filter((record) => record.chatId === chatId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(toSummary);
  };

  const createTerminal = async (
    chatId: string,
    createOptions: {
      readonly cols?: unknown;
      readonly rows?: unknown;
      readonly title?: unknown;
    } = {}
  ): Promise<WorkspaceTerminalSummary> => {
    const cols = parseDimension(createOptions.cols, 120, 20, 500, 'cols');
    const rows = parseDimension(createOptions.rows, 30, 5, 200, 'rows');
    if (createOptions.title !== undefined && typeof createOptions.title !== 'string') {
      throw badRequest('title must be a string');
    }
    const cwd = await resolveDirectory(chatId);
    const perChatActive = [...records.values()].filter(
      (record) => record.chatId === chatId && record.status === 'running' && !record.closing
    ).length;
    if (perChatActive >= maxPerChat) {
      throw conflict(
        `A chat may run at most ${maxPerChat} interactive terminals`,
        'terminal_limit_exceeded'
      );
    }
    const globalActive = [...records.values()].filter(
      (record) => record.status === 'running' && !record.closing
    ).length;
    if (globalActive >= maxActive) {
      throw conflict(
        `At most ${maxActive} interactive terminals may run concurrently`,
        'terminal_limit_exceeded'
      );
    }
    const shell = options.shell ?? resolveDefaultShell(baseEnv);
    const env = sanitizeTerminalEnv(baseEnv);
    const handle = spawner.spawn({
      shell,
      args: ['-l'],
      cwd,
      env,
      cols,
      rows
    });
    const titleRaw =
      typeof createOptions.title === 'string' ? createOptions.title.trim() : '';
    const id = `term-${randomUUID()}`;
    const record: TerminalRecord = {
      id,
      chatId,
      title: titleRaw.length > 0 ? titleRaw.slice(0, 120) : `终端 ${perChatActive + 1}`,
      cwd,
      shell,
      createdAt: new Date().toISOString(),
      cols,
      rows,
      handle,
      status: 'running',
      exitCode: null,
      signal: null,
      exitedAt: null,
      seq: 0,
      chunks: [],
      ringBytes: 0,
      hasTrimmed: false,
      pendingOutput: '',
      flushTimer: null,
      clients: new Set(),
      paste: createBracketedPasteTracker(),
      closing: false,
      closingPromise: null,
      exitWaiters: []
    };
    records.set(id, record);
    handle.onData((chunk) => appendOutput(record, chunk));
    handle.onDiagnostic(() => {
      // Bridge diagnostics stay on fd 2 and are intentionally not echoed to terminals.
    });
    handle.onExit((event) => finalizeExit(record, event));
    return toSummary(record);
  };

  const attachClient = (
    terminalId: string,
    afterSeq: number,
    stream: SseStream
  ): (() => void) => {
    const record = records.get(terminalId);
    if (!record) {
      throw notFound(`Terminal not found: ${terminalId}`, 'terminal_not_found');
    }
    const earliest = earliestSeqOf(record);
    const latest = record.seq;
    const needsResync =
      (afterSeq === 0 && record.hasTrimmed) ||
      (afterSeq > 0 && afterSeq < earliest) ||
      afterSeq > latest;
    const reason = afterSeq > latest ? 'seq_ahead' : 'buffer_trimmed';
    const now = new Date().toISOString();
    if (afterSeq === 0 || needsResync) {
      if (needsResync) {
        stream.send(
          {
            seq: latest,
            kind: 'resync',
            type: 'resync',
            cols: record.cols,
            rows: record.rows,
            terminalId,
            chatId: record.chatId,
            reason,
            earliestSeq: earliest,
            latestSeq: latest,
            timestamp: now
          },
          { event: 'resync', id: latest }
        );
      }
      const data = record.chunks.map((chunk) => chunk.data).join('');
      stream.send(
        {
          seq: latest,
          kind: 'snapshot',
          type: 'snapshot',
          cols: record.cols,
          rows: record.rows,
          terminalId,
          chatId: record.chatId,
          data,
          snapshot: data,
          terminal: toSummary(record),
          earliestSeq: earliest,
          latestSeq: latest,
          timestamp: now
        },
        { event: 'snapshot', id: latest }
      );
      if (record.status === 'exited') {
        stream.send(
          {
            seq: latest,
            kind: 'exit',
            type: 'exit',
            cols: record.cols,
            rows: record.rows,
            terminalId,
            chatId: record.chatId,
            exitCode: record.exitCode,
            signal: record.signal,
            exitedAt: record.exitedAt,
            terminal: toSummary(record),
            timestamp: now
          },
          { event: 'exit', id: latest }
        );
      }
    } else {
      for (const chunk of record.chunks) {
        if (chunk.seq > afterSeq) {
          stream.send(
            {
              seq: chunk.seq,
              kind: 'output',
              type: 'output',
              cols: record.cols,
              rows: record.rows,
              terminalId,
              chatId: record.chatId,
              data: chunk.data,
              timestamp: now
            },
            { event: 'output', id: chunk.seq }
          );
        }
      }
      if (record.status === 'exited') {
        stream.send(
          {
            seq: latest,
            kind: 'exit',
            type: 'exit',
            cols: record.cols,
            rows: record.rows,
            terminalId,
            chatId: record.chatId,
            exitCode: record.exitCode,
            signal: record.signal,
            exitedAt: record.exitedAt,
            terminal: toSummary(record),
            timestamp: now
          },
          { event: 'exit', id: latest }
        );
      }
    }
    if (!stream.closed) record.clients.add(stream);
    return () => {
      record.clients.delete(stream);
    };
  };

  const input = (
    terminalId: string,
    data: unknown,
    repairBracketedPaste: boolean
  ): TerminalInputResult => {
    const record = records.get(terminalId);
    if (!record) {
      throw notFound(`Terminal not found: ${terminalId}`, 'terminal_not_found');
    }
    if (typeof data !== 'string') {
      throw badRequest('data must be a string');
    }
    if (Buffer.byteLength(data, 'utf8') > MAX_INPUT_BYTES) {
      throw badRequest(`data exceeds maximum input size of ${MAX_INPUT_BYTES} bytes`);
    }
    if (record.status === 'exited' || record.closing) {
      throw conflict('Terminal has exited', 'terminal_exited');
    }
    const payload = record.paste.process(data, repairBracketedPaste);
    if (payload.length > 0) record.handle.writeInput(payload);
    return {
      ok: true,
      terminalId,
      seq: record.seq,
      bytes: Buffer.byteLength(payload, 'utf8')
    };
  };

  const resize = (
    terminalId: string,
    rawCols: unknown,
    rawRows: unknown
  ): TerminalResizeResult => {
    const record = records.get(terminalId);
    if (!record) {
      throw notFound(`Terminal not found: ${terminalId}`, 'terminal_not_found');
    }
    const cols = parseDimension(rawCols, record.cols, 20, 500, 'cols');
    const rows = parseDimension(rawRows, record.rows, 5, 200, 'rows');
    if (record.status === 'exited' || record.closing) {
      throw conflict('Terminal has exited', 'terminal_exited');
    }
    record.cols = cols;
    record.rows = rows;
    record.handle.writeControl(`${JSON.stringify({ type: 'resize', cols, rows })}\n`);
    return { ok: true, terminalId, cols, rows };
  };

  const close = async (
    terminalId: string
  ): Promise<{ readonly closed: true; readonly terminalId: string }> => {
    const record = records.get(terminalId);
    if (!record) {
      throw notFound(`Terminal not found: ${terminalId}`, 'terminal_not_found');
    }
    if (record.status === 'exited') {
      closeClients(record);
      records.delete(terminalId);
      return { closed: true, terminalId };
    }
    if (record.closingPromise === null) {
      record.closing = true;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      record.closingPromise = new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          if (killTimer !== null) clearTimeout(killTimer);
          if (forceTimer !== null) clearTimeout(forceTimer);
          resolve();
        };
        record.exitWaiters.push(finish);
        try {
          record.handle.terminateGroup('SIGHUP');
        } catch {
          // Escalation timer below still attempts SIGKILL.
        }
        killTimer = setTimeout(() => {
          killTimer = null;
          if (record.status === 'exited') {
            finish();
            return;
          }
          try {
            record.handle.terminateGroup('SIGKILL');
          } catch {
            // Synthetic exit below finalizes cleanup.
          }
          forceTimer = setTimeout(() => {
            forceTimer = null;
            if (record.status !== 'exited') {
              finalizeExit(record, { code: null, signal: 'SIGKILL' });
            }
            finish();
          }, 120);
          forceTimer.unref?.();
        }, exitKillDelayMs);
        killTimer.unref?.();
      });
    }
    await record.closingPromise;
    closeClients(record);
    records.delete(terminalId);
    return { closed: true, terminalId };
  };

  const dispose = (): Promise<void> => {
    if (disposePromise !== null) return disposePromise;
    disposePromise = (async () => {
      const ids = [...records.keys()];
      await Promise.all(
        ids.map(async (id) => {
          try {
            const record = records.get(id);
            if (record && record.status === 'exited') {
              closeClients(record);
              records.delete(id);
              return;
            }
            await close(id);
          } catch {
            // Shutdown cleanup is best-effort and idempotent.
          }
        })
      );
      records.clear();
    })();
    return disposePromise;
  };

  return {
    resolveDirectory,
    async assertChatExists(chatId: string): Promise<void> {
      const chat = await chatLookup.lookupChat(chatId);
      if (!chat.exists) {
        throw notFound(`Chat session not found: ${chatId}`, 'chat_not_found');
      }
    },
    assertTerminalExists(terminalId: string): void {
      if (!records.has(terminalId)) {
        throw notFound(`Terminal not found: ${terminalId}`, 'terminal_not_found');
      }
    },
    listTerminals,
    createTerminal,
    attachClient,
    input,
    resize,
    close,
    dispose
  };
}

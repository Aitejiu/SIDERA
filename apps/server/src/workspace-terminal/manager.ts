import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

import {
  BRACKETED_PASTE_END,
  WORKSPACE_TERMINAL_BATCH_MS,
  WORKSPACE_TERMINAL_DEFAULT_COLS,
  WORKSPACE_TERMINAL_DEFAULT_ROWS,
  WORKSPACE_TERMINAL_MAX_BUFFER_BYTES,
  WORKSPACE_TERMINAL_MAX_GLOBAL,
  WORKSPACE_TERMINAL_MAX_INPUT_BYTES,
  WORKSPACE_TERMINAL_MAX_PER_CHAT,
  WORKSPACE_TERMINAL_MAX_ROWS,
  WORKSPACE_TERMINAL_MAX_COLS,
  WORKSPACE_TERMINAL_MAX_TITLE_LENGTH,
  WORKSPACE_TERMINAL_MIN_COLS,
  WORKSPACE_TERMINAL_MIN_ROWS,
  WorkspaceTerminalError,
  type CreateWorkspaceTerminalInput,
  type PtyExitInfo,
  type PtyProcessHandle,
  type PtySpawner,
  type WorkspaceTerminalDirectoryResolver,
  type WorkspaceTerminalSessionSummary,
  type WorkspaceTerminalStatus,
  type WorkspaceTerminalStreamEvent,
  type WorkspaceTerminalSubscribeHandlers,
  type WriteWorkspaceTerminalInputOptions
} from './contracts.js';
import {
  advanceBracketedPasteState,
  INITIAL_BRACKETED_PASTE_STATE,
  spawnPythonPosixPty,
  type BracketedPasteState
} from './pty-bridge.js';

export interface WorkspaceTerminalManagerOptions {
  readonly directoryResolver: WorkspaceTerminalDirectoryResolver;
  readonly spawner?: PtySpawner;
  readonly maxPerChat?: number;
  readonly maxGlobal?: number;
  readonly maxBufferBytes?: number;
  readonly batchWindowMs?: number;
}

interface BufferedChunk {
  readonly seq: number;
  readonly data: string;
  readonly bytes: number;
}

interface ActiveSubscriber {
  readonly onEvent: (event: WorkspaceTerminalStreamEvent) => void;
  readonly onClose?: () => void;
}

interface ManagedTerminalSession {
  readonly terminalId: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  cols: number;
  rows: number;
  status: WorkspaceTerminalStatus;
  exitCode: number | null;
  signal: string | null;
  readonly createdAt: string;
  exitedAt: string | null;
  readonly pty: PtyProcessHandle;
  readonly decoder: StringDecoder;
  readonly chunks: BufferedChunk[];
  totalBytes: number;
  earliestSeq: number;
  latestSeq: number;
  pendingOutput: string;
  pendingOutputBytes: number;
  batchTimer: ReturnType<typeof setTimeout> | undefined;
  pasteState: BracketedPasteState;
  pendingReconnectPasteRepair: boolean;
  readonly subscribers: Set<ActiveSubscriber>;
  unsubscribePtyData: () => void;
  unsubscribePtyExit: () => void;
}

const IMMEDIATE_FLUSH_BYTES = 64 * 1024;
const MAX_RETAINED_EXITED_PER_CHAT = 8;

function validateCols(cols: number): number {
  if (
    !Number.isInteger(cols) ||
    cols < WORKSPACE_TERMINAL_MIN_COLS ||
    cols > WORKSPACE_TERMINAL_MAX_COLS
  ) {
    throw new WorkspaceTerminalError(
      400,
      'invalid_terminal_size',
      `'cols' must be an integer between ${WORKSPACE_TERMINAL_MIN_COLS} and ${WORKSPACE_TERMINAL_MAX_COLS}.`
    );
  }
  return cols;
}

function validateRows(rows: number): number {
  if (
    !Number.isInteger(rows) ||
    rows < WORKSPACE_TERMINAL_MIN_ROWS ||
    rows > WORKSPACE_TERMINAL_MAX_ROWS
  ) {
    throw new WorkspaceTerminalError(
      400,
      'invalid_terminal_size',
      `'rows' must be an integer between ${WORKSPACE_TERMINAL_MIN_ROWS} and ${WORKSPACE_TERMINAL_MAX_ROWS}.`
    );
  }
  return rows;
}

function trimUtf8TailToBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we never split a multibyte character.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

export class WorkspaceTerminalManager {
  readonly #directoryResolver: WorkspaceTerminalDirectoryResolver;
  readonly #spawner: PtySpawner;
  readonly #maxPerChat: number;
  readonly #maxGlobal: number;
  readonly #maxBufferBytes: number;
  readonly #batchWindowMs: number;

  readonly #sessions = new Map<string, ManagedTerminalSession>();
  readonly #chatTitleCounters = new Map<string, number>();
  readonly #pendingSpawnsByChat = new Map<string, number>();
  #pendingSpawnsGlobal = 0;
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(options: WorkspaceTerminalManagerOptions) {
    this.#directoryResolver = options.directoryResolver;
    this.#spawner = options.spawner ?? spawnPythonPosixPty;
    this.#maxPerChat = options.maxPerChat ?? WORKSPACE_TERMINAL_MAX_PER_CHAT;
    this.#maxGlobal = options.maxGlobal ?? WORKSPACE_TERMINAL_MAX_GLOBAL;
    this.#maxBufferBytes = options.maxBufferBytes ?? WORKSPACE_TERMINAL_MAX_BUFFER_BYTES;
    this.#batchWindowMs = options.batchWindowMs ?? WORKSPACE_TERMINAL_BATCH_MS;
  }

  listForChat(chatId: string): readonly WorkspaceTerminalSessionSummary[] {
    const items: WorkspaceTerminalSessionSummary[] = [];
    for (const session of this.#sessions.values()) {
      if (session.chatId === chatId) {
        items.push(this.#toSummary(session));
      }
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  get(terminalId: string): WorkspaceTerminalSessionSummary {
    const session = this.#requireSession(terminalId);
    return this.#toSummary(session);
  }

  async create(input: CreateWorkspaceTerminalInput): Promise<WorkspaceTerminalSessionSummary> {
    if (this.#closing) {
      throw new WorkspaceTerminalError(
        503,
        'terminal_service_closing',
        'Workspace terminal service is shutting down.'
      );
    }

    const cols = validateCols(input.cols ?? WORKSPACE_TERMINAL_DEFAULT_COLS);
    const rows = validateRows(input.rows ?? WORKSPACE_TERMINAL_DEFAULT_ROWS);
    const customTitle = input.title?.trim();
    if (customTitle !== undefined && customTitle.length > WORKSPACE_TERMINAL_MAX_TITLE_LENGTH) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        `'title' must be at most ${WORKSPACE_TERMINAL_MAX_TITLE_LENGTH} characters.`
      );
    }

    const resolved = await this.#directoryResolver.resolveChatDirectory(input.chatId);

    if (this.#closing) {
      throw new WorkspaceTerminalError(
        503,
        'terminal_service_closing',
        'Workspace terminal service is shutting down.'
      );
    }

    const runningInChat =
      this.#countRunningForChat(input.chatId) + (this.#pendingSpawnsByChat.get(input.chatId) ?? 0);
    if (runningInChat >= this.#maxPerChat) {
      throw new WorkspaceTerminalError(
        409,
        'terminal_limit_reached',
        `At most ${this.#maxPerChat} active terminals are allowed per chat.`
      );
    }

    const runningGlobal = this.#countRunningGlobal() + this.#pendingSpawnsGlobal;
    if (runningGlobal >= this.#maxGlobal) {
      throw new WorkspaceTerminalError(
        409,
        'terminal_limit_reached',
        `At most ${this.#maxGlobal} active terminals are allowed globally.`
      );
    }

    this.#pendingSpawnsGlobal += 1;
    this.#pendingSpawnsByChat.set(
      input.chatId,
      (this.#pendingSpawnsByChat.get(input.chatId) ?? 0) + 1
    );

    let pty: PtyProcessHandle;
    try {
      pty = await this.#spawner({
        cwd: resolved.directory,
        cols,
        rows
      });
    } finally {
      this.#pendingSpawnsGlobal = Math.max(0, this.#pendingSpawnsGlobal - 1);
      const nextChatPending = (this.#pendingSpawnsByChat.get(input.chatId) ?? 1) - 1;
      if (nextChatPending <= 0) {
        this.#pendingSpawnsByChat.delete(input.chatId);
      } else {
        this.#pendingSpawnsByChat.set(input.chatId, nextChatPending);
      }
    }

    if (this.#closing) {
      await pty.kill().catch(() => undefined);
      throw new WorkspaceTerminalError(
        503,
        'terminal_service_closing',
        'Workspace terminal service is shutting down.'
      );
    }

    this.#pruneExitedSessionsForChat(input.chatId);

    const terminalId = randomUUID();
    const nextNumber = (this.#chatTitleCounters.get(input.chatId) ?? 0) + 1;
    this.#chatTitleCounters.set(input.chatId, nextNumber);
    const title = customTitle && customTitle.length > 0 ? customTitle : `终端 ${nextNumber}`;

    const session: ManagedTerminalSession = {
      terminalId,
      chatId: input.chatId,
      title,
      cwd: resolved.directory,
      shell: pty.shell,
      cols,
      rows,
      status: 'running',
      exitCode: null,
      signal: null,
      createdAt: new Date().toISOString(),
      exitedAt: null,
      pty,
      decoder: new StringDecoder('utf8'),
      chunks: [],
      totalBytes: 0,
      earliestSeq: 0,
      latestSeq: 0,
      pendingOutput: '',
      pendingOutputBytes: 0,
      batchTimer: undefined,
      pasteState: INITIAL_BRACKETED_PASTE_STATE,
      pendingReconnectPasteRepair: false,
      subscribers: new Set(),
      unsubscribePtyData: () => undefined,
      unsubscribePtyExit: () => undefined
    };

    // Register session BEFORE attaching PTY listeners so synchronous earlyChunks / fast exits are never dropped.
    this.#sessions.set(terminalId, session);

    session.unsubscribePtyData = pty.onData((chunk) => {
      this.#handlePtyData(session, chunk);
    });
    session.unsubscribePtyExit = pty.onExit((exitInfo) => {
      this.#handlePtyExit(session, exitInfo);
    });

    return this.#toSummary(session);
  }

  subscribe(
    terminalId: string,
    afterSeq: number,
    handlers: WorkspaceTerminalSubscribeHandlers
  ): () => void {
    const session = this.#requireSession(terminalId);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      throw new WorkspaceTerminalError(
        400,
        'invalid_request',
        "'afterSeq' must be a non-negative integer."
      );
    }

    // Flush pending micro-batch synchronously before computing replay cursor.
    this.#flushPendingOutput(session);

    const subscriber: ActiveSubscriber = {
      onEvent: handlers.onEvent,
      ...(handlers.onClose === undefined ? {} : { onClose: handlers.onClose })
    };

    if (afterSeq > 0 && session.pasteState.inBracketedPaste) {
      session.pendingReconnectPasteRepair = true;
    }

    if (afterSeq < session.earliestSeq || afterSeq > session.latestSeq) {
      subscriber.onEvent({
        type: 'resync',
        terminalId: session.terminalId,
        seq: session.latestSeq,
        earliestSeq: session.earliestSeq,
        data: this.#joinRetainedData(session),
        status: session.status,
        cols: session.cols,
        rows: session.rows,
        exitCode: session.exitCode,
        signal: session.signal
      });
    } else if (afterSeq === 0) {
      subscriber.onEvent({
        type: 'snapshot',
        terminalId: session.terminalId,
        seq: session.latestSeq,
        earliestSeq: session.earliestSeq,
        data: this.#joinRetainedData(session),
        status: session.status,
        cols: session.cols,
        rows: session.rows,
        exitCode: session.exitCode,
        signal: session.signal
      });
    } else {
      for (const chunk of session.chunks) {
        if (chunk.seq > afterSeq) {
          subscriber.onEvent({
            type: 'output',
            terminalId: session.terminalId,
            seq: chunk.seq,
            data: chunk.data
          });
        }
      }
    }

    if (session.status === 'exited') {
      subscriber.onEvent({
        type: 'exit',
        terminalId: session.terminalId,
        seq: session.latestSeq,
        exitCode: session.exitCode,
        signal: session.signal,
        exitedAt: session.exitedAt ?? new Date().toISOString()
      });
    }

    session.subscribers.add(subscriber);
    return () => {
      session.subscribers.delete(subscriber);
    };
  }

  writeInput(
    terminalId: string,
    data: string,
    options?: WriteWorkspaceTerminalInputOptions
  ): void {
    const session = this.#requireSession(terminalId);
    if (session.status !== 'running') {
      throw new WorkspaceTerminalError(
        409,
        'terminal_exited',
        'Cannot write input to an exited terminal session.'
      );
    }
    const byteLength = Buffer.byteLength(data, 'utf8');
    if (byteLength > WORKSPACE_TERMINAL_MAX_INPUT_BYTES) {
      throw new WorkspaceTerminalError(
        400,
        'input_too_large',
        `Terminal input exceeds the ${WORKSPACE_TERMINAL_MAX_INPUT_BYTES} byte limit.`
      );
    }

    let payload = data;
    const shouldRepair =
      (options?.repairBracketedPaste === true || session.pendingReconnectPasteRepair) &&
      session.pasteState.inBracketedPaste;
    session.pendingReconnectPasteRepair = false;

    if (shouldRepair && !payload.startsWith(BRACKETED_PASTE_END)) {
      payload = BRACKETED_PASTE_END + payload;
    }

    if (payload.length === 0) return;
    session.pasteState = advanceBracketedPasteState(session.pasteState, payload);
    session.pty.write(payload);
  }

  resize(terminalId: string, cols: number, rows: number): { readonly cols: number; readonly rows: number } {
    const session = this.#requireSession(terminalId);
    const validCols = validateCols(cols);
    const validRows = validateRows(rows);
    if (session.status !== 'running') {
      throw new WorkspaceTerminalError(
        409,
        'terminal_exited',
        'Cannot resize an exited terminal session.'
      );
    }
    session.cols = validCols;
    session.rows = validRows;
    session.pty.resize(validCols, validRows);
    return { cols: validCols, rows: validRows };
  }

  async closeTerminal(
    terminalId: string
  ): Promise<{ readonly closed: true; readonly terminalId: string }> {
    const session = this.#requireSession(terminalId);
    this.#sessions.delete(terminalId);
    this.#clearBatchTimer(session);
    session.unsubscribePtyData();
    session.unsubscribePtyExit();

    for (const subscriber of [...session.subscribers]) {
      subscriber.onClose?.();
    }
    session.subscribers.clear();

    await session.pty.kill();
    return { closed: true, terminalId };
  }

  close(): Promise<void> {
    this.#closing = true;
    this.#closePromise ??= (async () => {
      const active = [...this.#sessions.values()];
      this.#sessions.clear();
      for (const session of active) {
        this.#clearBatchTimer(session);
        session.unsubscribePtyData();
        session.unsubscribePtyExit();
        for (const subscriber of [...session.subscribers]) {
          subscriber.onClose?.();
        }
        session.subscribers.clear();
      }
      await Promise.allSettled(active.map((session) => session.pty.kill()));
    })();
    return this.#closePromise;
  }

  #requireSession(terminalId: string): ManagedTerminalSession {
    const session = this.#sessions.get(terminalId);
    if (session === undefined) {
      throw new WorkspaceTerminalError(
        404,
        'terminal_not_found',
        `Workspace terminal '${terminalId}' was not found.`
      );
    }
    return session;
  }

  #countRunningForChat(chatId: string): number {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.chatId === chatId && session.status === 'running') {
        count += 1;
      }
    }
    return count;
  }

  #countRunningGlobal(): number {
    let count = 0;
    for (const session of this.#sessions.values()) {
      if (session.status === 'running') {
        count += 1;
      }
    }
    return count;
  }

  #pruneExitedSessionsForChat(chatId: string): void {
    const exited: ManagedTerminalSession[] = [];
    for (const session of this.#sessions.values()) {
      if (session.chatId === chatId && session.status === 'exited') {
        exited.push(session);
      }
    }
    if (exited.length < MAX_RETAINED_EXITED_PER_CHAT) return;
    exited.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const excess = exited.length - MAX_RETAINED_EXITED_PER_CHAT + 1;
    for (let i = 0; i < excess; i += 1) {
      const target = exited[i]!;
      this.#sessions.delete(target.terminalId);
      for (const subscriber of [...target.subscribers]) {
        subscriber.onClose?.();
      }
      target.subscribers.clear();
    }
  }

  #handlePtyData(session: ManagedTerminalSession, chunk: Buffer): void {
    if (!this.#sessions.has(session.terminalId)) return;
    const text = session.decoder.write(chunk);
    if (text.length === 0) return;

    session.pendingOutput += text;
    session.pendingOutputBytes += Buffer.byteLength(text, 'utf8');

    if (this.#batchWindowMs <= 0 || session.pendingOutputBytes >= IMMEDIATE_FLUSH_BYTES) {
      this.#flushPendingOutput(session);
      return;
    }

    if (session.batchTimer === undefined) {
      session.batchTimer = setTimeout(() => {
        session.batchTimer = undefined;
        this.#flushPendingOutput(session);
      }, this.#batchWindowMs);
      session.batchTimer.unref?.();
    }
  }

  #handlePtyExit(session: ManagedTerminalSession, exitInfo: PtyExitInfo): void {
    if (!this.#sessions.has(session.terminalId)) return;
    const trailing = session.decoder.end();
    if (trailing.length > 0) {
      session.pendingOutput += trailing;
      session.pendingOutputBytes += Buffer.byteLength(trailing, 'utf8');
    }
    this.#flushPendingOutput(session);

    if (session.status === 'exited') return;
    session.status = 'exited';
    session.exitCode = exitInfo.exitCode;
    session.signal = exitInfo.signal;
    session.exitedAt = new Date().toISOString();

    const event: WorkspaceTerminalStreamEvent = {
      type: 'exit',
      terminalId: session.terminalId,
      seq: session.latestSeq,
      exitCode: session.exitCode,
      signal: session.signal,
      exitedAt: session.exitedAt
    };
    for (const subscriber of [...session.subscribers]) {
      subscriber.onEvent(event);
    }
  }

  #clearBatchTimer(session: ManagedTerminalSession): void {
    if (session.batchTimer !== undefined) {
      clearTimeout(session.batchTimer);
      session.batchTimer = undefined;
    }
  }

  #flushPendingOutput(session: ManagedTerminalSession): void {
    this.#clearBatchTimer(session);
    if (session.pendingOutput.length === 0) return;

    const rawData = session.pendingOutput;
    session.pendingOutput = '';
    session.pendingOutputBytes = 0;

    const seq = session.latestSeq + 1;
    session.latestSeq = seq;

    let retainedData = rawData;
    let retainedBytes = Buffer.byteLength(retainedData, 'utf8');

    if (retainedBytes > this.#maxBufferBytes) {
      retainedData = trimUtf8TailToBytes(retainedData, this.#maxBufferBytes);
      retainedBytes = Buffer.byteLength(retainedData, 'utf8');
      session.chunks.length = 0;
      session.totalBytes = 0;
      // Prior content was truncated, so any older cursor must resync.
      session.earliestSeq = seq;
    }

    session.chunks.push({ seq, data: retainedData, bytes: retainedBytes });
    session.totalBytes += retainedBytes;

    while (session.totalBytes > this.#maxBufferBytes && session.chunks.length > 1) {
      const evicted = session.chunks.shift()!;
      session.totalBytes -= evicted.bytes;
      session.earliestSeq = Math.max(session.earliestSeq, evicted.seq);
    }

    const event: WorkspaceTerminalStreamEvent = {
      type: 'output',
      terminalId: session.terminalId,
      seq,
      data: rawData
    };
    for (const subscriber of [...session.subscribers]) {
      subscriber.onEvent(event);
    }
  }

  #joinRetainedData(session: ManagedTerminalSession): string {
    if (session.chunks.length === 0) return '';
    if (session.chunks.length === 1) return session.chunks[0]!.data;
    return session.chunks.map((chunk) => chunk.data).join('');
  }

  #toSummary(session: ManagedTerminalSession): WorkspaceTerminalSessionSummary {
    return {
      terminalId: session.terminalId,
      chatId: session.chatId,
      title: session.title,
      cwd: session.cwd,
      shell: session.shell,
      cols: session.cols,
      rows: session.rows,
      status: session.status,
      exitCode: session.exitCode,
      signal: session.signal,
      pid: session.pty.pid,
      latestSeq: session.latestSeq,
      createdAt: session.createdAt,
      exitedAt: session.exitedAt
    };
  }
}

export const WORKSPACE_TERMINAL_DEFAULT_COLS = 120;
export const WORKSPACE_TERMINAL_DEFAULT_ROWS = 30;
export const WORKSPACE_TERMINAL_MIN_COLS = 20;
export const WORKSPACE_TERMINAL_MAX_COLS = 500;
export const WORKSPACE_TERMINAL_MIN_ROWS = 5;
export const WORKSPACE_TERMINAL_MAX_ROWS = 200;
export const WORKSPACE_TERMINAL_MAX_INPUT_BYTES = 256 * 1024;
export const WORKSPACE_TERMINAL_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_TERMINAL_MAX_PER_CHAT = 8;
export const WORKSPACE_TERMINAL_MAX_GLOBAL = 32;
export const WORKSPACE_TERMINAL_BATCH_MS = 2;
export const WORKSPACE_TERMINAL_MAX_TITLE_LENGTH = 80;

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';

export interface ResolvedTerminalWorkspace {
  readonly chatId: string;
  readonly directory: string;
}

export interface WorkspaceTerminalDirectoryResolver {
  resolveChatDirectory(chatId: string): Promise<ResolvedTerminalWorkspace>;
}

export type WorkspaceTerminalStatus = 'running' | 'exited';

export interface WorkspaceTerminalSessionSummary {
  readonly terminalId: string;
  readonly chatId: string;
  readonly title: string;
  readonly cwd: string;
  readonly shell: string;
  readonly cols: number;
  readonly rows: number;
  readonly status: WorkspaceTerminalStatus;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly pid: number | null;
  readonly latestSeq: number;
  readonly createdAt: string;
  readonly exitedAt: string | null;
}

export type WorkspaceTerminalStreamEvent =
  | {
      readonly type: 'snapshot';
      readonly terminalId: string;
      readonly seq: number;
      readonly earliestSeq: number;
      readonly data: string;
      readonly status: WorkspaceTerminalStatus;
      readonly cols: number;
      readonly rows: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | {
      readonly type: 'resync';
      readonly terminalId: string;
      readonly seq: number;
      readonly earliestSeq: number;
      readonly data: string;
      readonly status: WorkspaceTerminalStatus;
      readonly cols: number;
      readonly rows: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
    }
  | {
      readonly type: 'output';
      readonly terminalId: string;
      readonly seq: number;
      readonly data: string;
    }
  | {
      readonly type: 'exit';
      readonly terminalId: string;
      readonly seq: number;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly exitedAt: string;
    };

export interface CreateWorkspaceTerminalInput {
  readonly chatId: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly title?: string;
}

export interface WriteWorkspaceTerminalInputOptions {
  readonly repairBracketedPaste?: boolean;
}

export interface WorkspaceTerminalSubscribeHandlers {
  readonly onEvent: (event: WorkspaceTerminalStreamEvent) => void;
  readonly onClose?: () => void;
}

export interface PtySpawnRequest {
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly shell?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface PtyExitInfo {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export interface PtyProcessHandle {
  readonly pid: number | null;
  readonly shell: string;
  write(data: string | Buffer): void;
  resize(cols: number, rows: number): void;
  kill(): Promise<void>;
  onData(listener: (chunk: Buffer) => void): () => void;
  onExit(listener: (exit: PtyExitInfo) => void): () => void;
}

export type PtySpawner = (request: PtySpawnRequest) => Promise<PtyProcessHandle>;

export class WorkspaceTerminalError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceTerminalError';
    this.status = status;
    this.code = code;
  }
}

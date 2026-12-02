export const FRAME_DATA = 0;
export const FRAME_CREDIT = 1;
export const FRAME_CLOSE = 2;
export const FRAME_RESIZE = 3;

export interface WireFrame {
  readonly channel: number;
  readonly kind: number;
  readonly payload: Buffer;
}

export function encodeFrame(channel: number, kind: number, payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(9 + payload.length);
  frame.writeUInt32LE(channel >>> 0, 0);
  frame.writeUInt8(kind & 0xff, 4);
  frame.writeUInt32LE(payload.length >>> 0, 5);
  if (payload.length > 0) {
    payload.copy(frame, 9);
  }
  return frame;
}

export function encodeCreditFrame(channel: number, bytes: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt32LE(bytes >>> 0, 0);
  return encodeFrame(channel, FRAME_CREDIT, payload);
}

export function encodeResizeFrame(channel: number, cols: number, rows: number): Buffer {
  const payload = Buffer.allocUnsafe(4);
  payload.writeUInt16LE(cols & 0xffff, 0);
  payload.writeUInt16LE(rows & 0xffff, 2);
  return encodeFrame(channel, FRAME_RESIZE, payload);
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class FrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): WireFrame[] {
    if (chunk.length === 0) return [];
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames: WireFrame[] = [];
    let offset = 0;
    while (offset + 9 <= this.#buffer.length) {
      const channel = this.#buffer.readUInt32LE(offset);
      const kind = this.#buffer.readUInt8(offset + 4);
      const length = this.#buffer.readUInt32LE(offset + 5);
      if (length > MAX_FRAME_BYTES) {
        throw new Error(`Herdr framed payload exceeds limit (${length} bytes).`);
      }
      if (offset + 9 + length > this.#buffer.length) break;
      const payload = Buffer.from(this.#buffer.subarray(offset + 9, offset + 9 + length));
      frames.push({ channel, kind, payload });
      offset += 9 + length;
    }
    if (offset > 0) {
      this.#buffer =
        offset === this.#buffer.length ? Buffer.alloc(0) : Buffer.from(this.#buffer.subarray(offset));
    }
    return frames;
  }
}

export interface HerdrStatusRecord {
  readonly state: string;
  readonly app?: string;
  readonly kind?: string | null;
  readonly msg?: string;
  readonly progress?: number | null;
  readonly title?: string;
}

export interface HerdrTerminalRecord {
  readonly address: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly state: 'live' | 'finished';
  readonly pid: number | null;
  readonly created_ms: number;
  readonly cols: number;
  readonly rows: number;
  readonly screen: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly keep?: boolean;
  readonly notify?: boolean;
  readonly parent?: string | null;
  readonly status?: HerdrStatusRecord | null;
  readonly turn?: number;
  readonly exit_code?: number | null;
  readonly signal?: number | null;
  readonly reason?: string | null;
  /**
   * Process generation key captured by the transport for this specific terminal.run call:
   * - `string`: observed generation key (`${pid}:${startTicks}` or `${pid}:unverified`)
   * - `null`: transport already observed this spawned PID as `exited` on initial capture
   * - `undefined`: synthetic transport without process generation tracking
   */
  readonly trackedProcessKey?: string | null;
}

export interface HerdrRunTerminalParams {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly size: { readonly cols: number; readonly rows: number };
  readonly keep: false;
  readonly no_parent: true;
  readonly no_notify: true;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface HerdrReadScreenResult {
  readonly text: string;
  readonly complete: boolean;
  readonly how: string;
  readonly why?: string | null;
}

export interface HerdrCoreEvent {
  readonly kind: string;
  readonly terminal?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly status?: HerdrStatusRecord | null;
  readonly turn?: number;
  readonly state?: 'live' | 'finished';
  readonly exit_code?: number | null;
  readonly signal?: number | null;
  readonly reason?: string | null;
  readonly raw?: unknown;
}

export interface HerdrCoreTransport {
  /** Return currently active isolated core identity without spawning a new core. */
  getRunningCore(): { readonly coreId: string; readonly pid: number } | null;
  ensureStarted(): Promise<{ readonly coreId: string; readonly pid: number }>;
  runTerminal(params: HerdrRunTerminalParams): Promise<HerdrTerminalRecord>;
  getTerminal(address: string): Promise<HerdrTerminalRecord | null>;
  /** Strictly passive visible-screen read; lines MUST always be 0 to never inject TUI scroll input. */
  readScreen(address: string, options: { readonly lines: 0 }): Promise<HerdrReadScreenResult>;
  /** Strictly passive observer attach; never types or resizes. */
  attachObserve(
    address: string,
    options: {
      readonly cols: number;
      readonly rows: number;
      readonly observe: true;
      readonly resize_notifications: true;
    },
    handlers: {
      readonly onData: (chunk: string) => void;
      readonly onResize?: (cols: number, rows: number) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }>;
  subscribeEvents(
    address: string,
    handlers: {
      readonly onEvent: (event: HerdrCoreEvent) => void;
      readonly onClose: () => void;
    }
  ): Promise<{ readonly close: () => void }>;
  sendInput(
    address: string,
    text: string
  ): Promise<{ readonly started?: boolean | null; readonly status?: string | null; readonly turn: number }>;
  sendKeys(
    address: string,
    keys: readonly string[]
  ): Promise<{ readonly status?: string | null; readonly turn: number }>;
  interrupt(
    address: string,
    timeoutSeconds?: number
  ): Promise<{ readonly outcome: string; readonly key: string }>;
  resize(address: string, cols: number, rows: number): Promise<void>;
  killTerminal(address: string): Promise<HerdrTerminalRecord | null>;
  removeTerminal(address: string): Promise<void>;
  /** Confirm that a previously owned terminal PID (or specific generation key) has genuinely exited. */
  verifyProcessExited?(
    pid: number,
    generationKey?: string,
    options?: { readonly onBeforeSignal?: () => void }
  ): Promise<boolean>;
  stop(): Promise<void>;
}

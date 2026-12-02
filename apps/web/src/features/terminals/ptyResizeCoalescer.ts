/**
 * Timer-injected PTY resize coalescer adapted from Munder Difflin's
 * ptyResizeCoalescer: collapses rapid resize bursts over a 150ms settle window,
 * emits zero IPC/HTTP traffic when a burst returns to its origin size, and
 * cancels cleanly on control-lease loss, generation change, or unmount.
 */
export const PTY_RESIZE_SETTLE_MS = 150;

export interface PtySize {
  readonly cols: number;
  readonly rows: number;
}

export interface PtyResizeCoalescerOptions {
  readonly initialSize: PtySize;
  readonly settleMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly onSend: (cols: number, rows: number) => void;
}

export interface PtyResizeCoalescer {
  schedule(cols: number, rows: number): void;
  flush(): void;
  cancel(): void;
  syncCommitted(cols: number, rows: number): void;
}

function sameSize(left: PtySize, right: PtySize): boolean {
  return left.cols === right.cols && left.rows === right.rows;
}

export function createPtyResizeCoalescer(options: PtyResizeCoalescerOptions): PtyResizeCoalescer {
  const settleMs = options.settleMs ?? PTY_RESIZE_SETTLE_MS;
  const setTimer =
    options.setTimer ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  let committed: PtySize = { ...options.initialSize };
  let burstOrigin: PtySize | null = null;
  let pending: PtySize | null = null;
  let timer: unknown = null;

  const clearPending = (): void => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    burstOrigin = null;
    pending = null;
  };

  const commitPending = (): void => {
    const origin = burstOrigin;
    const target = pending;
    clearPending();
    if (!origin || !target) return;
    if (sameSize(origin, target)) return;
    committed = target;
    options.onSend(target.cols, target.rows);
  };

  return {
    schedule(cols: number, rows: number): void {
      const next: PtySize = { cols, rows };
      if (burstOrigin === null) {
        if (sameSize(committed, next)) return;
        burstOrigin = committed;
      }
      pending = next;
      if (timer !== null) clearTimer(timer);
      timer = setTimer(commitPending, settleMs);
    },
    flush(): void {
      commitPending();
    },
    cancel(): void {
      clearPending();
    },
    syncCommitted(cols: number, rows: number): void {
      committed = { cols, rows };
      if (burstOrigin !== null && pending !== null && sameSize(committed, pending)) {
        clearPending();
      }
    }
  };
}

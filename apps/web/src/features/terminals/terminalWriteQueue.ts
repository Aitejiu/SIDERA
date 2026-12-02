/**
 * Per-terminal serialized write queue inspired by T3 Code's terminalInputWriter.
 * Ensures rapid key presses, line submissions, interrupts, and resizes execute
 * strictly in FIFO order while isolating individual errors from subsequent items.
 */
export interface TerminalWriteQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
}

export function createTerminalWriteQueue(): TerminalWriteQueue {
  let tail: Promise<void> = Promise.resolve();

  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      const run = tail.then(() => task());
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    }
  };
}

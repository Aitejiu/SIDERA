import * as React from 'react';

export interface LocalTransferItem {
  readonly id: string;
  readonly kind: 'upload' | 'download';
  readonly label: string;
  readonly fileName: string;
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  readonly progress: number;
  readonly bytesTransferred: number;
  readonly bytesTotal: number;
  readonly speedBps: number;
  readonly error?: string;
}

let localTransfers: LocalTransferItem[] = [];
const listeners = new Set<() => void>();
const abortHandlers = new Map<string, () => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function beginLocalTransfer(input: {
  readonly kind: 'upload' | 'download';
  readonly label: string;
  readonly fileName: string;
  readonly bytesTotal: number;
}): string {
  const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const item: LocalTransferItem = {
    id,
    kind: input.kind,
    label: input.label,
    fileName: input.fileName,
    status: 'running',
    progress: 0,
    bytesTransferred: 0,
    bytesTotal: input.bytesTotal,
    speedBps: 0
  };
  localTransfers = [item, ...localTransfers].slice(0, 30);
  emit();
  return id;
}

export function registerLocalTransferAbort(id: string, handler: () => void): void {
  abortHandlers.set(id, handler);
}

export function updateLocalTransfer(
  id: string,
  patch: Partial<Omit<LocalTransferItem, 'id' | 'kind' | 'label' | 'fileName'>>
): void {
  localTransfers = localTransfers.map((item) =>
    item.id === id ? { ...item, ...patch } : item
  );
  emit();
}

export function finishLocalTransfer(
  id: string,
  status: LocalTransferItem['status'],
  error?: string
): void {
  abortHandlers.delete(id);
  localTransfers = localTransfers.map((item) =>
    item.id === id
      ? {
          ...item,
          status,
          progress: status === 'succeeded' ? 1 : item.progress,
          bytesTransferred: status === 'succeeded' ? item.bytesTotal : item.bytesTransferred,
          ...(error ? { error } : {})
        }
      : item
  );
  emit();
}

export function cancelLocalTransfer(id: string): void {
  const handler = abortHandlers.get(id);
  if (handler) {
    try {
      handler();
    } catch {
      // Ignore abort errors.
    }
  }
  finishLocalTransfer(id, 'cancelled');
}

export function clearFinishedLocalTransfers(): void {
  localTransfers = localTransfers.filter((item) => item.status === 'running');
  emit();
}

export function useLocalTransfers(): readonly LocalTransferItem[] {
  const [snapshot, setSnapshot] = React.useState<readonly LocalTransferItem[]>(localTransfers);
  React.useEffect(() => {
    const listener = (): void => setSnapshot(localTransfers);
    listeners.add(listener);
    listener();
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return snapshot;
}

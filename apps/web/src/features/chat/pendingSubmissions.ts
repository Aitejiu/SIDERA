export type PendingPhase = 'submitting' | 'unknown';

export interface PendingSubmission {
  readonly inputId: string;
  readonly snapshot: string;
  readonly phase: PendingPhase;
}

const pendingByChat = new Map<string, PendingSubmission>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribePendingSubmissions(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPendingSubmission(chatId: string): PendingSubmission | null {
  return pendingByChat.get(chatId) ?? null;
}

export function setPendingSubmission(chatId: string, pending: PendingSubmission): void {
  pendingByChat.set(chatId, pending);
  emit();
}

export function markPendingSubmissionUnknown(chatId: string, inputId: string): boolean {
  const current = pendingByChat.get(chatId);
  if (current === undefined || current.inputId !== inputId) return false;
  if (current.phase === 'unknown') return true;
  pendingByChat.set(chatId, { ...current, phase: 'unknown' });
  emit();
  return true;
}

export function settlePendingSubmission(chatId: string, inputId: string): boolean {
  const current = pendingByChat.get(chatId);
  if (current === undefined || current.inputId !== inputId) return false;
  pendingByChat.delete(chatId);
  emit();
  return true;
}

export interface PendingSubmission {
  readonly inputId: string;
  readonly snapshot: string;
}

const pendingByChat = new Map<string, PendingSubmission>();

export function getPendingSubmission(chatId: string): PendingSubmission | null {
  return pendingByChat.get(chatId) ?? null;
}

export function setPendingSubmission(chatId: string, pending: PendingSubmission): void {
  pendingByChat.set(chatId, pending);
}

export function clearPendingSubmission(chatId: string): void {
  pendingByChat.delete(chatId);
}

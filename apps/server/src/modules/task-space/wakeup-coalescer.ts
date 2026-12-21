import type { WakeupReceipt } from './types.js';

export interface PresenceState {
  readonly active: boolean;
  readonly reason: string | null;
  readonly expiresAt: string | null;
}

export interface WakeupFlushResult {
  readonly chatId: string;
  readonly delivered: boolean;
  readonly held: boolean;
  readonly count: number;
  readonly reason: string;
  readonly receipts: readonly WakeupReceipt[];
  readonly message?: string;
}

export interface WakeupCoalescerOptions {
  readonly quietWindowMs: number;
  readonly presenceTtlMs?: number;
  readonly isChatRunning: (chatId: string) => boolean;
  readonly buildWakeupText: (chatId: string, receipts: readonly WakeupReceipt[]) => string;
  readonly deliver: (
    chatId: string,
    receipts: readonly WakeupReceipt[],
    wakeupText: string
  ) => Promise<boolean> | boolean;
  readonly onInboxChanged?: (chatId: string, count: number) => void;
}

export interface WakeupCoalescer {
  enqueue(chatId: string, receipt: WakeupReceipt): void;
  setPresence(chatId: string, active: boolean, reason?: string | null): Promise<WakeupFlushResult | null>;
  getPresence(chatId: string): PresenceState;
  getInbox(chatId: string): readonly WakeupReceipt[];
  getPendingCount(chatId: string): number;
  getInboxCount(chatId: string): number;
  isHeld(chatId: string): boolean;
  onChatIdle(chatId: string): Promise<WakeupFlushResult | null>;
  flush(chatId: string, reason?: string, forcePresence?: boolean): Promise<WakeupFlushResult>;
  dispose(): void;
}

interface PresenceInternal {
  active: boolean;
  reason: string | null;
  expiresAtMs: number | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createWakeupCoalescer(options: WakeupCoalescerOptions): WakeupCoalescer {
  const quietWindowMs = Math.max(0, options.quietWindowMs);
  const presenceTtlMs = Math.max(1, options.presenceTtlMs ?? 15_000);
  const presence = new Map<string, PresenceInternal>();
  const pending = new Map<string, WakeupReceipt[]>();
  const inbox = new Map<string, WakeupReceipt[]>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const flushing = new Set<string>();
  let disposed = false;

  const getPresenceInternal = (chatId: string): PresenceInternal => {
    let state = presence.get(chatId);
    if (!state) {
      state = { active: false, reason: null, expiresAtMs: null, timer: null };
      presence.set(chatId, state);
    }
    if (state.active && state.expiresAtMs !== null && Date.now() >= state.expiresAtMs) {
      state.active = false;
      state.reason = null;
      state.expiresAtMs = null;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    return state;
  };

  const isPresenceActive = (chatId: string): boolean => getPresenceInternal(chatId).active;

  const isHeld = (chatId: string): boolean =>
    isPresenceActive(chatId) || options.isChatRunning(chatId);

  const notifyInbox = (chatId: string): void => {
    const list = inbox.get(chatId) ?? [];
    try {
      options.onInboxChanged?.(chatId, list.length);
    } catch {
      // Observers must never break receipt delivery.
    }
  };

  const pushToInbox = (chatId: string, receipts: readonly WakeupReceipt[]): void => {
    if (receipts.length === 0) return;
    const list = inbox.get(chatId) ?? [];
    list.push(...receipts);
    inbox.set(chatId, list);
    notifyInbox(chatId);
  };

  const clearPendingTimer = (chatId: string): void => {
    const timer = timers.get(chatId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(chatId);
    }
  };

  const scheduleQuietWindow = (chatId: string): void => {
    clearPendingTimer(chatId);
    const timer = setTimeout(() => {
      timers.delete(chatId);
      void flush(chatId, 'quiet_window', false);
    }, quietWindowMs);
    timer.unref?.();
    timers.set(chatId, timer);
  };

  const buildState = (chatId: string): PresenceState => {
    const state = getPresenceInternal(chatId);
    if (!state.active) return { active: false, reason: null, expiresAt: null };
    return {
      active: true,
      reason: state.reason,
      expiresAt:
        state.expiresAtMs !== null ? new Date(state.expiresAtMs).toISOString() : null
    };
  };

  const flush = async (
    chatId: string,
    reason = 'manual',
    forcePresence = false
  ): Promise<WakeupFlushResult> => {
    clearPendingTimer(chatId);
    const pendingList = pending.get(chatId) ?? [];
    pending.delete(chatId);
    const inboxList = inbox.get(chatId) ?? [];
    inbox.delete(chatId);
    const combined = [...pendingList, ...inboxList];
    if (combined.length === 0) {
      notifyInbox(chatId);
      return {
        chatId,
        delivered: false,
        held: false,
        count: 0,
        reason,
        receipts: []
      };
    }
    if (flushing.has(chatId)) {
      pushToInbox(chatId, combined);
      return {
        chatId,
        delivered: false,
        held: true,
        count: combined.length,
        reason,
        receipts: combined
      };
    }
    const presenceActive = isPresenceActive(chatId);
    if ((!forcePresence && presenceActive) || options.isChatRunning(chatId)) {
      pushToInbox(chatId, combined);
      return {
        chatId,
        delivered: false,
        held: true,
        count: combined.length,
        reason,
        receipts: combined
      };
    }
    flushing.add(chatId);
    let wakeupText: string;
    try {
      wakeupText = options.buildWakeupText(chatId, combined);
    } catch {
      flushing.delete(chatId);
      pushToInbox(chatId, combined);
      return {
        chatId,
        delivered: false,
        held: true,
        count: combined.length,
        reason,
        receipts: combined
      };
    }
    let delivered = false;
    try {
      delivered = await options.deliver(chatId, combined, wakeupText);
    } catch {
      delivered = false;
    } finally {
      flushing.delete(chatId);
    }
    if (!delivered) {
      pushToInbox(chatId, combined);
      return {
        chatId,
        delivered: false,
        held: true,
        count: combined.length,
        reason,
        receipts: combined
      };
    }
    return {
      chatId,
      delivered: true,
      held: false,
      count: combined.length,
      reason,
      receipts: combined,
      message: wakeupText
    };
  };

  const expirePresence = (chatId: string): void => {
    const state = presence.get(chatId);
    if (!state) return;
    state.active = false;
    state.reason = null;
    state.expiresAtMs = null;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if ((pending.get(chatId)?.length ?? 0) > 0 || (inbox.get(chatId)?.length ?? 0) > 0) {
      void flush(chatId, 'presence_expired', false);
    }
  };

  const setPresence = async (
    chatId: string,
    active: boolean,
    reason?: string | null
  ): Promise<WakeupFlushResult | null> => {
    const state = getPresenceInternal(chatId);
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    if (active) {
      state.active = true;
      state.reason = typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;
      state.expiresAtMs = Date.now() + presenceTtlMs;
      state.timer = setTimeout(() => expirePresence(chatId), presenceTtlMs);
      state.timer.unref?.();
      return null;
    }
    state.active = false;
    state.reason = null;
    state.expiresAtMs = null;
    return flush(chatId, 'presence_released', false);
  };

  return {
    enqueue(chatId: string, receipt: WakeupReceipt): void {
      if (disposed) return;
      if (isHeld(chatId)) {
        pushToInbox(chatId, [receipt]);
        return;
      }
      const list = pending.get(chatId) ?? [];
      list.push(receipt);
      pending.set(chatId, list);
      scheduleQuietWindow(chatId);
    },

    setPresence,

    getPresence(chatId: string): PresenceState {
      return buildState(chatId);
    },

    getInbox(chatId: string): readonly WakeupReceipt[] {
      return [...(inbox.get(chatId) ?? [])];
    },

    getPendingCount(chatId: string): number {
      return pending.get(chatId)?.length ?? 0;
    },

    getInboxCount(chatId: string): number {
      return inbox.get(chatId)?.length ?? 0;
    },

    isHeld,

    async onChatIdle(chatId: string): Promise<WakeupFlushResult | null> {
      const hasWork =
        (pending.get(chatId)?.length ?? 0) > 0 || (inbox.get(chatId)?.length ?? 0) > 0;
      if (!hasWork) return null;
      return flush(chatId, 'chat_idle', false);
    },

    flush,

    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const state of presence.values()) {
        if (state.timer !== null) clearTimeout(state.timer);
      }
      presence.clear();
      pending.clear();
      inbox.clear();
      flushing.clear();
    }
  };
}

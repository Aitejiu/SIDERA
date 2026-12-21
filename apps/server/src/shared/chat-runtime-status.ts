export type ChatRuntimeStatusListener = (chatId: string, running: boolean) => void;

export interface ChatRuntimeStatusRegistry {
  markRunning(chatId: string, running: boolean): void;
  isRunning(chatId: string): boolean;
  listRunning(): readonly string[];
  subscribe(listener: ChatRuntimeStatusListener): () => void;
}

export function createChatRuntimeStatusRegistry(): ChatRuntimeStatusRegistry {
  const running = new Set<string>();
  const listeners = new Set<ChatRuntimeStatusListener>();

  const notify = (chatId: string, value: boolean): void => {
    for (const listener of [...listeners]) {
      try {
        listener(chatId, value);
      } catch {
        // Runtime observers must never break a turn lifecycle.
      }
    }
  };

  return {
    markRunning(chatId: string, value: boolean): void {
      const previous = running.has(chatId);
      if (value) {
        running.add(chatId);
      } else {
        running.delete(chatId);
      }
      if (previous !== value) notify(chatId, value);
    },

    isRunning(chatId: string): boolean {
      return running.has(chatId);
    },

    listRunning(): readonly string[] {
      return [...running];
    },

    subscribe(listener: ChatRuntimeStatusListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}

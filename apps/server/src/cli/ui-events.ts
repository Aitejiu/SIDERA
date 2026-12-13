export type UiEventInput =
  | {
      readonly type: 'chats.changed';
      readonly chatId?: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'catalog.changed';
      readonly resource: 'roles' | 'runtime-configs' | 'resources';
      readonly resourceId?: string;
    }
  | {
      readonly type: 'chat.unread';
      readonly chatId: string;
    }
  | {
      readonly type: 'ui.open_chat';
      readonly chatId: string;
      readonly focus: boolean;
    }
  | {
      readonly type: 'task_space.updated';
      readonly projectKey?: string | null;
      readonly taskId?: string;
      readonly revision?: number;
    }
  | {
      readonly type: 'runtimes.updates_changed';
      readonly runtimeId?: string;
      readonly status?: string;
    }
  | {
      readonly type: 'runtimes.usage_updated';
      readonly computedAt?: string;
    };

export type UiEvent = UiEventInput & {
  readonly id: number;
  readonly at: string;
};

interface Subscriber {
  readonly listener: (event: UiEvent) => void;
  readonly onClose?: () => void;
}

/**
 * In-memory SSE event bus broadcasting lightweight UI synchronization
 * invalidations (`chats.changed`, `catalog.changed`, `chat.unread`, `ui.open_chat`, `task_space.updated`).
 */
export class UiEventBus {
  readonly #now: () => string;
  readonly #subscribers = new Set<Subscriber>();
  #seq = 0;
  #closed = false;

  constructor(now: () => string = () => new Date().toISOString()) {
    this.#now = now;
  }

  publish(input: UiEventInput): UiEvent | undefined {
    if (this.#closed) return undefined;
    this.#seq += 1;
    const event: UiEvent = {
      ...input,
      id: this.#seq,
      at: this.#now()
    };
    for (const sub of [...this.#subscribers]) {
      try {
        sub.listener(event);
      } catch {
        // Ignore broken listener during teardown.
      }
    }
    return event;
  }

  subscribe(listener: (event: UiEvent) => void, onClose?: () => void): () => void {
    if (this.#closed) {
      onClose?.();
      return () => undefined;
    }
    const sub: Subscriber = {
      listener,
      ...(onClose === undefined ? {} : { onClose })
    };
    this.#subscribers.add(sub);
    return () => {
      this.#subscribers.delete(sub);
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const active = [...this.#subscribers];
    this.#subscribers.clear();
    for (const sub of active) {
      try {
        sub.onClose?.();
      } catch {
        // Ignore SSE close errors on shutdown.
      }
    }
  }
}

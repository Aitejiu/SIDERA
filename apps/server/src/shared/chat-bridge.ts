import type { ChatMetadata, ChatMetadataStore } from './session-meta-ports.js';

export interface ChatTranscriptTurn {
  readonly turnNumber: number;
  readonly turnId?: string;
  readonly runtimeId?: string;
  readonly model?: string | null;
  readonly userText: string;
  readonly assistantText: string;
  readonly toolSummaries?: readonly unknown[];
  readonly timestamp?: string;
}

export interface ChatTranscriptSnapshot {
  readonly chatId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly cwd: string | null;
  readonly unbound: boolean;
  readonly runtimeId?: string;
  readonly profileId?: string;
  readonly metadata: ChatMetadata | null;
  readonly turns: readonly ChatTranscriptTurn[];
}

export interface ChatSendResult {
  readonly mode: 'started' | 'queued' | 'steered';
  readonly sessionId: string;
  readonly inputId?: string;
  readonly queued?: unknown;
  readonly outcome?: unknown;
}

export interface ExternalChatTurnHandle {
  complete(result: {
    readonly outcome?: 'completed' | 'aborted' | 'failed' | 'queued';
    readonly assistantText?: string;
    readonly errorMessage?: string;
  }): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/**
 * Narrow cross-module bridge implemented by the chats module in the composition
 * root. Task-space, shares and CLI consumers depend only on this port.
 */
export interface ChatCreateBridgeInput {
  readonly profileId?: string;
  readonly cwd?: string;
  readonly unbound?: boolean;
  readonly runtimeId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly title?: string;
  readonly parentChatId?: string | null;
  readonly spaceId?: string | null;
  readonly demandId?: string | null;
  readonly subtopic?: string | null;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly repoRoot?: string | null;
  readonly isWorktree?: boolean;
  readonly roleKind?: string | null;
}

export interface ChatCoordinationPort {
  readonly metadataStore: ChatMetadataStore;
  publishEvent(sessionId: string, payload: Record<string, unknown>): void;
  ensureAttached(chatId: string): Promise<void>;
  createChat?(input: ChatCreateBridgeInput): Promise<{ readonly chatId: string; readonly sessionId: string }>;
  readTranscript(chatId: string): Promise<ChatTranscriptSnapshot | null>;
  sendMessage(
    chatId: string,
    text: string,
    options?: {
      readonly deliveryMode?: 'send' | 'queue' | 'steer';
      readonly attachments?: readonly unknown[];
    }
  ): Promise<ChatSendResult>;
  runTrackedTurn?(
    chatId: string,
    text: string
  ): Promise<{
    readonly outcome: 'completed' | 'aborted' | 'failed';
    readonly assistantText: string;
    readonly errorMessage?: string;
  }>;
  beginExternalTurn?(
    chatId: string,
    promptText: string,
    options?: { readonly skipIfBusy?: boolean }
  ): Promise<ExternalChatTurnHandle | null>;
  getSummary(chatId: string): Promise<Record<string, unknown> | null>;
}

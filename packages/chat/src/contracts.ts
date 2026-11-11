import type { Uuid } from '@workbench/runtime';

export type ChatStatus = 'active' | 'archived';
export type ChatInputKind = 'message' | 'directory_command';
export type ChatInputStatus = 'accepted' | 'rejected' | 'duplicate';

export interface ChatSummary {
  readonly chatId: Uuid;
  readonly roleId: Uuid;
  readonly title: string;
  readonly directory?: string;
  readonly status: ChatStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatCreateRequest {
  readonly roleId: Uuid;
  readonly directory?: string;
  readonly title?: string;
}

export interface ChatInputRequest {
  /** Caller-stable idempotency id; a retry with the same id returns the original receipt. */
  readonly inputId: Uuid;
  readonly kind: ChatInputKind;
  readonly text: string;
}

export interface ChatInputReceipt {
  readonly inputId: Uuid;
  readonly chatId: Uuid;
  readonly status: ChatInputStatus;
  readonly reasonCode?: string;
}

/**
 * Chat public entry. W01 only fixes the composition seam; queueing, execution
 * association and event records arrive in W05.
 */
export interface ChatService {
  create(request: ChatCreateRequest): Promise<ChatSummary>;
  read(chatId: Uuid): Promise<ChatSummary>;
  submit(chatId: Uuid, input: ChatInputRequest): Promise<ChatInputReceipt>;
}

export type ChatModuleErrorCode = 'chat_unavailable' | 'chat_not_found' | 'invalid_request';

export class ChatModuleError extends Error {
  readonly code: ChatModuleErrorCode;
  readonly reasonCode?: string;

  constructor(code: ChatModuleErrorCode, message: string, reasonCode?: string) {
    super(message);
    this.name = 'ChatModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

export interface ModuleMigration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const chatMigrations: readonly ModuleMigration[] = [];

import type { Uuid } from '@workbench/runtime';

import {
  ChatModuleError,
  type ChatCreateRequest,
  type ChatInputReceipt,
  type ChatInputRequest,
  type ChatService,
  type ChatSummary,
  type ModuleMigration
} from './contracts.js';

class UnavailableChatService implements ChatService {
  async create(_request: ChatCreateRequest): Promise<ChatSummary> {
    throw this.#unavailable();
  }

  async read(_chatId: Uuid): Promise<ChatSummary> {
    throw this.#unavailable();
  }

  async submit(_chatId: Uuid, _input: ChatInputRequest): Promise<ChatInputReceipt> {
    throw this.#unavailable();
  }

  #unavailable(): ChatModuleError {
    return new ChatModuleError(
      'chat_unavailable',
      'Chat persistence is not available in this build.',
      'not_implemented'
    );
  }
}

export interface ChatModule {
  readonly service: ChatService;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: 'available' | 'not_implemented';
}

export interface ChatModuleOptions {
  readonly service?: ChatService;
}

export function createChatModule(options: ChatModuleOptions = {}): ChatModule {
  return Object.freeze({
    service: options.service ?? new UnavailableChatService(),
    migrations: Object.freeze([]) satisfies readonly ModuleMigration[],
    availability: options.service ? ('available' as const) : ('not_implemented' as const)
  });
}

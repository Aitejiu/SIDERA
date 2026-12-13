import {
  ChatModuleError,
  type ChatAgentNoteRequest,
  type ChatCompactReceipt,
  type ChatCreateRequest,
  type ChatInputReceipt,
  type ChatInputRequest,
  type ChatInterruptAndSendReceipt,
  type ChatInterruptAndSendRequest,
  type ChatModuleOptions,
  type ChatRecord,
  type ChatRecordsPage,
  type ChatService,
  type ChatSummary,
  type ChatUiCommandRequest,
  type ChatUpdateTodosReceipt,
  type ChatUpdateTodosRequest,
  type ModuleMigration
} from './contracts.js';
import { chatMigrations } from './migrations.js';
import { ChatServiceImpl } from './service.js';

class UnavailableChatService implements ChatService {
  async create(_request: ChatCreateRequest): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async read(_chatId: string): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async list(): Promise<readonly ChatSummary[]> {
    throw this.#unavailable();
  }
  async rename(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async updateMetadata(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async renameTopicGroup(): Promise<import('./contracts.js').ChatGroupTopicRenameReceipt> {
    throw this.#unavailable();
  }
  async summarizeTitle(): Promise<import('./contracts.js').ChatSummarizeTitleReceipt> {
    throw this.#unavailable();
  }
  setTitleSummarizer(): void {
    return;
  }
  async archive(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async setPinned(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async unarchive(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async deleteArchived(): Promise<import('./contracts.js').ChatDeleteReceipt> {
    throw this.#unavailable();
  }
  async switchRole(): Promise<import('./contracts.js').ChatRoleSwitchReceipt> {
    throw this.#unavailable();
  }
  async restartContext(): Promise<import('./contracts.js').ChatContextRestartReceipt> {
    throw this.#unavailable();
  }
  async submit(_chatId: string, _input: ChatInputRequest): Promise<ChatInputReceipt> {
    throw this.#unavailable();
  }
  async runLocalCommand(): Promise<import('./contracts.js').ChatLocalCommandReceipt> {
    throw this.#unavailable();
  }
  async setDirectory(): Promise<import('./contracts.js').ChatSetDirectoryReceipt> {
    throw this.#unavailable();
  }
  async runShellCommand(): Promise<import('./contracts.js').ChatShellCommandReceipt> {
    throw this.#unavailable();
  }
  async search(): Promise<import('./contracts.js').ChatSearchHit[]> {
    throw this.#unavailable();
  }
  async inputs(): Promise<readonly import('./contracts.js').ChatInputView[]> {
    throw this.#unavailable();
  }
  async readInput(): Promise<import('./contracts.js').ChatInputView> {
    throw this.#unavailable();
  }
  async projectContext(): Promise<import('./contracts.js').ChatProjectContext> {
    throw this.#unavailable();
  }
  async directorySuggestions(): Promise<import('./contracts.js').ChatDirectorySuggestions> {
    throw this.#unavailable();
  }
  async stageAttachment(): Promise<import('./contracts.js').ChatAttachmentView> {
    throw this.#unavailable();
  }
  async readAttachment(): Promise<import('./contracts.js').ChatAttachmentView> {
    throw this.#unavailable();
  }
  async editPending(): Promise<import('./contracts.js').ChatInputView> {
    throw this.#unavailable();
  }
  async withdraw(): Promise<import('./contracts.js').ChatInputView> {
    throw this.#unavailable();
  }
  async retry(): Promise<ChatInputReceipt> {
    throw this.#unavailable();
  }
  async stop(): Promise<import('./contracts.js').ChatStopReceipt> {
    throw this.#unavailable();
  }
  async interruptAndSend(
    _chatId: string,
    _inputId: string,
    _request: ChatInterruptAndSendRequest
  ): Promise<ChatInterruptAndSendReceipt> {
    throw this.#unavailable();
  }
  async replyApproval(
    _chatId: string,
    _requestId: string,
    _request: import('./contracts.js').ChatApprovalReplyRequest
  ): Promise<import('./contracts.js').ChatApprovalReplyReceipt> {
    throw this.#unavailable();
  }
  async resumeQueue(): Promise<import('./contracts.js').ChatResumeReceipt> {
    throw this.#unavailable();
  }
  async updateSettings(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async compact(): Promise<ChatCompactReceipt> {
    throw this.#unavailable();
  }
  async records(): Promise<ChatRecordsPage> {
    throw this.#unavailable();
  }
  subscribeRecords(
    _chatId: string,
    _listener: (record: import('./contracts.js').ChatRecord) => void,
    _onClose?: () => void
  ): () => void {
    throw this.#unavailable();
  }
  async reconcile(): Promise<ChatSummary> {
    throw this.#unavailable();
  }
  async turnSnapshot(): Promise<import('./contracts.js').ChatTurnSnapshot> {
    throw this.#unavailable();
  }
  async updateTodos(_chatId: string, _request: ChatUpdateTodosRequest): Promise<ChatUpdateTodosReceipt> {
    throw this.#unavailable();
  }
  async appendAgentNote(_chatId: string, _request: ChatAgentNoteRequest): Promise<ChatRecord> {
    throw this.#unavailable();
  }
  async appendUiCommand(_chatId: string, _request: ChatUiCommandRequest): Promise<ChatRecord> {
    throw this.#unavailable();
  }
  async close(): Promise<void> {
    return;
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
  close(): Promise<void>;
}

export type { ChatModuleOptions };

export function createChatModule(options: ChatModuleOptions = {}): ChatModule {
  const service =
    options.service ??
    (options.database && options.catalog && options.runtime && options.defaultWorkspaceDirectory
      ? new ChatServiceImpl({
          database: options.database,
          catalog: options.catalog,
          runtime: options.runtime,
          defaultWorkspaceDirectory: options.defaultWorkspaceDirectory,
          ...(options.projectRoots === undefined ? {} : { projectRoots: options.projectRoots }),
          ...(options.additionalProjectRoots === undefined
            ? {}
            : { additionalProjectRoots: options.additionalProjectRoots }),
          ...(options.showProjectRootsInComposer === undefined
            ? {}
            : { showProjectRootsInComposer: options.showProjectRootsInComposer }),
          ...(options.attachmentsDirectory === undefined
            ? {}
            : { attachmentsDirectory: options.attachmentsDirectory }),
          ...(options.imageCapability === undefined
            ? {}
            : { imageCapability: options.imageCapability }),
          ...(options.pollIntervalMs === undefined
            ? {}
            : { pollIntervalMs: options.pollIntervalMs }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
          ...(options.callerEnvironmentProvider === undefined
            ? {}
            : { callerEnvironmentProvider: options.callerEnvironmentProvider }),
          ...(options.titleSummarizer === undefined
            ? {}
            : { titleSummarizer: options.titleSummarizer }),
          ...(options.onChatSummaryChanged === undefined
            ? {}
            : { onChatSummaryChanged: options.onChatSummaryChanged })
        })
      : undefined);
  const resolved = service ?? new UnavailableChatService();
  return Object.freeze({
    service: resolved,
    migrations: Object.freeze(chatMigrations),
    availability: service ? ('available' as const) : ('not_implemented' as const),
    close: () => resolved.close()
  });
}

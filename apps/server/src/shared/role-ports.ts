export interface RoleRecentChatSummary {
  readonly chatId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly runtimeId: string;
  readonly cwd: string | null;
  readonly running: boolean;
}

export interface RoleRecentChatsPort {
  listRecentChats(
    profileId: string,
    limit?: number
  ): Promise<readonly RoleRecentChatSummary[]> | readonly RoleRecentChatSummary[];
}

export interface RoleAiDraftRequest {
  readonly request: string;
  readonly runtimeId?: string;
  readonly model?: string;
}

export interface RoleAiDraft {
  readonly id?: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly skillSlugs?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly permissions?: {
    readonly mode?: 'full-access' | 'read-only' | 'inherit';
    readonly disallowedTools?: readonly string[];
    readonly writablePaths?: readonly string[];
  };
  readonly preferredRuntimeId?: string;
  readonly preferredModel?: string;
  readonly nativeAutoMemory?: 'inherit' | 'off';
}

export interface RoleAiDraftGeneratorPort {
  generate(
    request: RoleAiDraftRequest
  ): Promise<RoleAiDraft> | RoleAiDraft;
}

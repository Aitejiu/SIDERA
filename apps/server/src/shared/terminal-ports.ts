export interface TerminalChatLookupEntry {
  readonly exists: boolean;
  readonly unbound: boolean;
  readonly cwd: string | null;
}

/**
 * Narrow L4 port used by the pure peripheral `workspace-terminal` module to resolve
 * a chat's bound workspace directory without importing sibling modules.
 */
export interface TerminalChatLookupPort {
  lookupChat(chatId: string): Promise<TerminalChatLookupEntry>;
}

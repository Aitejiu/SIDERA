export function emitOpenRoleChat(chatId: string): void {
  try {
    window.localStorage.setItem('sidera.pendingChatId', chatId);
    window.dispatchEvent(new CustomEvent('sidera:open-chat', { detail: { chatId } }));
  } catch {
    // Best-effort cross-panel event dispatch.
  }
}

export function emitStartChatWithRole(roleId: string): void {
  try {
    window.dispatchEvent(
      new CustomEvent('sidera:start-chat-with-role', {
        detail: { profileId: roleId, roleId }
      })
    );
  } catch {
    // Best-effort cross-panel event dispatch.
  }
}

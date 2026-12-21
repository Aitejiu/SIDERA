import * as React from 'react';
import { apiFetch } from '../../shared/api';
import type { AgentProfile, RoleRecentChatSummary } from '../../shared/types';

export function useRoleRecentChats(
  roles: readonly AgentProfile[],
  selectedId: string | null,
  setRoles: React.Dispatch<React.SetStateAction<AgentProfile[]>>
): void {
  React.useEffect(() => {
    if (!selectedId) return;
    const role = roles.find((entry) => entry.id === selectedId);
    if (!role || Array.isArray(role.recentChats)) return;
    let cancelled = false;
    void (async () => {
      try {
        const response = await apiFetch<{
          readonly chats?: readonly RoleRecentChatSummary[];
          readonly recentChats?: readonly RoleRecentChatSummary[];
        }>(`/api/roles/${encodeURIComponent(selectedId)}/chats`);
        const chats = Array.isArray(response?.chats)
          ? response.chats
          : Array.isArray(response?.recentChats)
            ? response.recentChats
            : null;
        if (cancelled || !chats) return;
        setRoles((previous) =>
          previous.map((entry) =>
            entry.id === selectedId ? { ...entry, recentChats: chats } : entry
          )
        );
      } catch {
        // Recent chats are a best-effort enrichment.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedId, roles, setRoles]);
}

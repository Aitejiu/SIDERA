import * as React from 'react';
import { apiFetch, apiRequest, errorMessage } from '../../shared/api';
import type {
  ChatCreateResponse,
  ChatDetailResponse,
  ChatSummary,
  RuntimeOverviewEntry
} from '../../shared/types';
import { notice, type PickOption } from '../../shared/ui';
import type { ChatsPanelProps } from './chatsPanelTypes';
import { parseShareEnvelope } from './ConversationShare';
import type { ChatSelectionState } from './useChatPanelSelection';
import type { ChatUiState } from './useChatPanelUi';

export function deriveRuntimeOptions(
  runtimes: readonly RuntimeOverviewEntry[]
): readonly PickOption<string>[] {
  const ids = new Map<string, string>();
  for (const runtime of runtimes) {
    ids.set(runtime.id, runtime.descriptor.brand?.name ?? runtime.id);
  }
  for (const fallback of ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh', 'muse']) {
    if (!ids.has(fallback)) ids.set(fallback, fallback);
  }
  return [...ids.entries()].map(([id, name]) => ({ value: id, label: `${name} (${id})` }));
}

function deriveExportMarkdown(
  detail: ChatDetailResponse | null,
  title: string
): string {
  if (!detail) return `# ${title}\n`;
  const lines: string[] = [`# ${title}`, ''];
  for (const entry of detail.ledger) {
    if (entry.kind !== 'turn_completed') continue;
    lines.push(`## 第 ${entry.turnNumber} 轮`, '');
    lines.push('**用户**', '', entry.userText || '（无文本）', '');
    lines.push('**助手**', '', entry.assistantText || '（无文本）', '');
  }
  return lines.join('\n');
}

export function useChatPanelHelpers(
  selection: ChatSelectionState,
  ui: ChatUiState,
  _props: ChatsPanelProps
) {
  const shareEnvelopes = React.useMemo(() => {
    const list: string[] = [];
    const regex =
      /<sidera_conversation_share\b[^>]*>[\s\S]*?<\/sidera_conversation_share>/gi;
    for (const entry of selection.detail?.ledger ?? []) {
      if (entry.kind !== 'turn_completed') continue;
      const content = entry.assistantText ?? '';
      let match: RegExpExecArray | null;
      const localRegex = new RegExp(regex.source, 'gi');
      while ((match = localRegex.exec(content)) !== null) {
        const parsed = parseShareEnvelope(match[0]);
        if (parsed && !ui.revokedShareIds.includes(parsed.shareId)) list.push(match[0]);
      }
    }
    return list;
  }, [selection.detail?.ledger, ui.revokedShareIds]);

  const profileOptions: readonly PickOption<string>[] = React.useMemo(() => {
    const options = selection.profiles.map((profile) => ({
      value: profile.id,
      label: `${profile.name} (${profile.id})`
    }));
    if (!options.some((option) => option.value === 'assistant')) {
      options.unshift({ value: 'assistant', label: '日常助手 (assistant)' });
    }
    return options;
  }, [selection.profiles]);

  const runtimeOptions = React.useMemo(
    () => deriveRuntimeOptions(selection.runtimes),
    [selection.runtimes]
  );

  const addAttachment = (path: string): void => {
    ui.setAttachments((previous) => {
      if (previous.some((attachment) => attachment.path === path)) return previous;
      return [...previous, { path, kind: 'file' }];
    });
  };

  const quoteFile = (path: string, lines?: string): void => {
    addAttachment(path);
    const token = `@${path}${lines ? `:${lines}` : ''}`;
    ui.setText((previous) =>
      previous.includes(token)
        ? previous
        : `${previous.trimEnd()}${previous.trim().length > 0 ? ' ' : ''}${token} `
    );
    notice(`已引用文件 ${path}${lines ? `:${lines}` : ''}`, 'info');
  };

  const appendQuoteText = (quote: string): void => {
    const cleaned = quote.trimEnd();
    if (cleaned.length === 0) return;
    ui.setText((previous) =>
      `${previous.trimEnd()}${previous.trim().length > 0 ? '\n' : ''}${cleaned}\n`
    );
  };

  const openFileInDrawer = (path: string, lineStart?: number, lineEnd?: number): void => {
    ui.focusNonceRef.current += 1;
    ui.setDrawerOpen(true);
    ui.setShareDrawerOpen(false);
    ui.setFocusRequest({
      nonce: ui.focusNonceRef.current,
      path,
      ...(lineStart !== undefined ? { lineStart } : {}),
      ...(lineEnd !== undefined ? { lineEnd } : {})
    });
  };

  const exportMarkdown = (): void => {
    if (!selection.detail) return;
    const markdown = deriveExportMarkdown(
      selection.detail,
      selection.detail.chat.title || '对话'
    );
    try {
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      if (typeof URL.createObjectURL === 'function') {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${(selection.detail.chat.title || 'chat').replace(
          /[^\w\u4e00-\u9fff-]+/g,
          '_'
        )}.md`;
        anchor.click();
        if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
      }
    } catch {
      // Best-effort download; still notify completion below.
    }
    notice('已导出 Markdown', 'ok');
  };

  const openBlob = async (blobId: string): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setBlobOpen(true);
    ui.setBlobTitle(blobId);
    ui.setBlobContent('');
    ui.setBlobError(null);
    ui.setBlobLoading(true);
    try {
      const response = await apiFetch<{ readonly content: string }>(
        `/api/chats/${encodeURIComponent(selection.selectedId)}/blobs/${encodeURIComponent(blobId)}`
      );
      ui.setBlobContent(typeof response.content === 'string' ? response.content : '');
    } catch (error) {
      ui.setBlobError(errorMessage(error));
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setBlobLoading(false);
    }
  };

  const forkChat = async (upToTurn?: number): Promise<void> => {
    if (!selection.selectedId) return;
    try {
      const response = await apiRequest<ChatCreateResponse>(
        'POST',
        `/api/chats/${encodeURIComponent(selection.selectedId)}/fork`,
        upToTurn !== undefined ? { upToTurn } : {}
      );
      if (response?.chat) {
        selection.setChats((previous) => [...previous, response.chat]);
        notice('已从此轮分叉新对话', 'ok');
        ui.setDraftMode(false);
        ui.resetTransientForChat();
        selection.selectChat(response.chat);
      }
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const startNewDraft = (): void => {
    ui.setDraftMode(true);
    selection.setSelectedId(null);
    selection.selectedIdRef.current = null;
    selection.setDetail(null);
    selection.setMobileDetailOpen(true);
  };

  const selectChatFromList = (chat: ChatSummary): void => {
    ui.setDraftMode(false);
    ui.resetTransientForChat();
    selection.selectChat(chat);
  };

  return {
    shareEnvelopes,
    profileOptions,
    runtimeOptions,
    addAttachment,
    quoteFile,
    appendQuoteText,
    openFileInDrawer,
    exportMarkdown,
    openBlob,
    forkChat,
    startNewDraft,
    selectChatFromList
  };
}

export type ChatHelpersState = ReturnType<typeof useChatPanelHelpers>;

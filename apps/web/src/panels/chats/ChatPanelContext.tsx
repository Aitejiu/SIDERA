import * as React from 'react';
import type { ChatActionsState } from './useChatPanelActions';
import type { ChatHelpersState } from './useChatPanelHelpers';
import type { ChatSelectionState } from './useChatPanelSelection';
import type { ChatUiState } from './useChatPanelUi';

export type ChatPanelControllerValue = ChatSelectionState &
  ChatUiState &
  ChatHelpersState &
  ChatActionsState;

export const ChatPanelContext = React.createContext<ChatPanelControllerValue | null>(null);

export function useChatPanelContext(): ChatPanelControllerValue {
  const value = React.useContext(ChatPanelContext);
  if (!value) throw new Error('useChatPanelContext must be used inside ChatsPanel');
  return value;
}

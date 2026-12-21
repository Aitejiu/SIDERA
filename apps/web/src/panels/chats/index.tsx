import * as React from 'react';
import { PaneResizer } from '../../shared/pane-resizer';
import { WorkbenchContext } from '../../shell/WorkbenchContext';
import { ChatPanelContext, type ChatPanelControllerValue } from './ChatPanelContext';
import { ChatPanelMain } from './ChatPanelMain';
import { ChatPanelModals } from './ChatPanelModals';
import { ChatSidebar } from './ChatSidebar';
import type { ChatsPanelProps } from './chatsPanelTypes';
import { ShareReaderDrawer } from './ShareReaderDrawer';
import { useChatPanelActions } from './useChatPanelActions';
import { useChatPanelHelpers } from './useChatPanelHelpers';
import { useChatSelection } from './useChatPanelSelection';
import { useChatPanelUi } from './useChatPanelUi';
import { WorkspaceDrawer } from './WorkspaceDrawer';

export type { ChatsPanelProps } from './chatsPanelTypes';

export function ChatsPanel(props: ChatsPanelProps): React.ReactElement {
  const workbench = React.useContext(WorkbenchContext);
  const selection = useChatSelection();
  const ui = useChatPanelUi();
  const helpers = useChatPanelHelpers(selection, ui, props);
  const actions = useChatPanelActions(selection, ui, helpers, props);
  const controllerValue: ChatPanelControllerValue = {
    ...selection,
    ...ui,
    ...helpers,
    ...actions
  };

  React.useEffect(() => {
    if (ui.draftMode || selection.selectedId) return;
    try {
      const pending = window.localStorage.getItem('sidera.pendingChatId');
      if (!pending) return;
      const target = selection.chats.find((chat) => chat.id === pending);
      if (!target) return;
      helpers.selectChatFromList(target);
      window.localStorage.removeItem('sidera.pendingChatId');
    } catch {
      // Ignore storage errors.
    }
  }, [selection.chats, selection.selectedId, ui.draftMode]);

  return (
    <ChatPanelContext.Provider value={controllerValue}>
      <div className={`panel-split ${selection.mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        {!workbench?.sidebarCollapsed ? (
          <div className="chat-sidebar-shell">
            <ChatSidebar
              chats={selection.chats}
              loading={selection.loadingChats}
              selectedId={selection.selectedId}
              query={ui.chatQuery}
              onQueryChange={ui.setChatQuery}
              onNewChat={helpers.startNewDraft}
              onSelect={helpers.selectChatFromList}
              onTogglePin={(chat) =>
                void selection.patchChat(chat.id, { pinned: !chat.pinned })
              }
              onToggleArchive={(chat) =>
                void selection.patchChat(chat.id, { archived: !chat.archived })
              }
              onInterrupt={(chat) => void actions.interruptChat(chat)}
              onDelete={(chat) => void actions.deleteChat(chat)}
              onRename={(chat, title) => selection.patchChat(chat.id, { title })}
              onMarkUnread={(chat) => void selection.patchChat(chat.id, { markRead: false })}
            />
            <PaneResizer
              orientation="vertical"
              value={workbench?.sidebarWidth ?? 276}
              min={220}
              max={440}
              defaultValue={276}
              storageKey="sidera.sidebarWidth"
              ariaLabel="调整对话侧栏宽度"
              onChange={(next) => {
                if (workbench) workbench.setSidebarWidth(next);
              }}
            />
          </div>
        ) : null}

        <section className={`panel-detail ${selection.mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
          <div className={`chat-layout ${selection.mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
            <ChatPanelMain authMode={props.authMode} />

            {ui.drawerOpen && selection.selectedId ? (
              <div className="workspace-drawer-shell" style={{ width: ui.drawerWidth }}>
                <PaneResizer
                  orientation="vertical"
                  invert
                  value={ui.drawerWidth}
                  min={280}
                  max={760}
                  defaultValue={420}
                  storageKey="sidera.workspace-drawer-width"
                  ariaLabel="调整工作区抽屉宽度"
                  onChange={ui.setDrawerWidth}
                />
                <WorkspaceDrawer
                  open={ui.drawerOpen}
                  chatId={selection.selectedId}
                  authMode={props.authMode}
                  cwd={selection.cwd || null}
                  focusRequest={ui.focusRequest}
                  onClose={() => ui.setDrawerOpen(false)}
                  onQuoteFile={helpers.quoteFile}
                  onGitStats={(changedFileCount, additions, deletions) =>
                    selection.setGitStats({ changedFileCount, additions, deletions })
                  }
                />
              </div>
            ) : null}

            <ShareReaderDrawer
              open={ui.shareDrawerOpen && Boolean(selection.selectedId)}
              shares={helpers.shareEnvelopes}
              onClose={() => ui.setShareDrawerOpen(false)}
              onRevoked={(shareId) =>
                ui.setRevokedShareIds((previous) =>
                  previous.includes(shareId) ? previous : [...previous, shareId]
                )
              }
            />
          </div>
        </section>
      </div>

      <ChatPanelModals />
    </ChatPanelContext.Provider>
  );
}

export default ChatsPanel;

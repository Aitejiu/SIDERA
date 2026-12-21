import * as React from 'react';
import type { AuthMode } from '../../shared/types';
import { notice, Spinner } from '../../shared/ui';
import { ChatComposer } from './ChatComposer';
import { ChatDraftHero } from './ChatDraftHero';
import { ChatHeaderBar } from './ChatHeaderBar';
import { ChatStream } from './ChatStream';
import { useChatPanelContext } from './ChatPanelContext';
import { WorkspaceTerminalDrawer } from './WorkspaceTerminalDrawer';

export function ChatPanelMain(props: { readonly authMode: AuthMode }): React.ReactElement {
  const c = useChatPanelContext();
  const emptyDetailNoDraft = !c.selectedId && !c.draftMode;

  if (emptyDetailNoDraft) {
    return (
      <div className="chat-main">
        <div className="detail-body">
          <div className="empty-state">
            <div className="empty-state-title">选择一个对话</div>
            <div className="empty-state-hint">
              从左侧选择会话，或点击「新建对话」直接进入冷启动草稿视图。
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (c.draftMode && !c.selectedId) {
    return (
      <div className="chat-main">
        <ChatDraftHero
          authMode={props.authMode}
          profiles={c.profiles}
          runtimes={c.runtimes}
          text={c.draftText}
          onTextChange={c.setDraftText}
          profileId={c.draftProfileId}
          onProfileChange={c.setDraftProfileId}
          runtimeId={c.draftRuntimeId}
          onRuntimeChange={(next) => {
            c.setDraftRuntimeId(next);
            if (next === 'antigravity' && c.draftModel.trim().length === 0) {
              c.setDraftModel('gemini-4-neon');
            }
          }}
          model={c.draftModel}
          onModelChange={c.setDraftModel}
          unbound={c.draftUnbound}
          cwd={c.draftCwd}
          onDirectoryChange={({ unbound, cwd: nextCwd }) => {
            c.setDraftUnbound(unbound);
            c.setDraftCwd(nextCwd);
          }}
          busy={c.draftSending}
          onSend={c.createDraftChat}
          permissionMode={c.draftPermissionMode}
          onPermissionModeChange={c.setDraftPermissionMode}
          targetMachineId={c.draftTargetMachineId}
          onTargetMachineChange={c.setDraftTargetMachineId}
        />
      </div>
    );
  }

  if (!c.selectedId || !c.selectedChat) {
    return (
      <div className="chat-main">
        <div className="detail-body">
          <Spinner label="加载会话…" />
        </div>
      </div>
    );
  }

  const selectedId = c.selectedId;
  const selectedChat = c.selectedChat;
  return (
    <div className="chat-main">
      <ChatHeaderBar
        chat={selectedChat}
        detail={c.detail}
        parentChat={c.parentChat}
        childChats={c.childChats}
        titleDraft={c.titleDraft}
        onTitleChange={c.setTitleDraft}
        onSaveTitle={() => {
          if (c.titleDraft.trim() !== selectedChat.title) {
            void c.patchChat(selectedId, { title: c.titleDraft.trim() });
          }
        }}
        onSelectChat={(chatId) => {
          const target = c.chats.find((chat) => chat.id === chatId);
          if (target) {
            c.setDraftMode(false);
            c.resetTransientForChat();
            c.selectChat(target);
          } else {
            c.openChatById(chatId);
          }
        }}
        onBackMobile={() => c.setMobileDetailOpen(false)}
        running={c.detailRunning}
        handoffPill={c.handoffPill}
        onDismissHandoff={() => c.setHandoffPill(null)}
        onOpenShare={() => c.setShareModalOpen(true)}
        onOpenShareReader={() => {
          c.setShareDrawerOpen(true);
          c.setDrawerOpen(false);
        }}
        onToggleTerminal={() => c.setTerminalOpen((previous) => !previous)}
        terminalVisible={c.terminalOpen}
        terminalActive={c.terminalHasActive}
        terminalEnabled={c.terminalEnabled}
        changedFileCount={c.gitStats.changedFileCount}
        additions={c.gitStats.additions}
        deletions={c.gitStats.deletions}
        onOpenChanges={() => {
          c.setDrawerOpen(true);
          c.setShareDrawerOpen(false);
        }}
        onToggleDrawer={() => {
          c.setDrawerOpen((previous) => !previous);
          c.setShareDrawerOpen(false);
        }}
        drawerOpen={c.drawerOpen}
        onExportMarkdown={c.exportMarkdown}
        onOpenTrace={(turnNumber) => {
          c.setTraceFocusTurn(turnNumber ?? null);
          c.setTraceOpen(true);
        }}
        onTogglePin={() => void c.patchChat(selectedId, { pinned: !selectedChat.pinned })}
        onToggleArchive={() =>
          void c.patchChat(selectedId, { archived: !selectedChat.archived })
        }
        onSwitchRuntime={c.openSwitchRuntime}
      />

      <ChatStream
        detail={c.detail}
        loading={c.detailLoading}
        running={c.detailRunning}
        streaming={c.streaming}
        liveText={c.liveText}
        runtimeId={c.selectedRuntimeId}
        model={c.selectedModel}
        workspaceFiles={c.workspaceFiles}
        cwd={c.cwd}
        sideQuestions={c.sideQuestions}
        shellRecords={c.shellRecords}
        findOpen={c.findOpen}
        onCloseFind={() => c.setFindOpen(false)}
        onOpenBlob={(blobId) => void c.openBlob(blobId)}
        onOpenFile={c.openFileInDrawer}
        onQuoteFile={(path, lineStart, lineEnd) =>
          c.quoteFile(
            path,
            lineStart !== undefined
              ? lineEnd !== undefined && lineEnd !== lineStart
                ? `${lineStart}-${lineEnd}`
                : String(lineStart)
              : undefined
          )
        }
        onQuoteText={c.appendQuoteText}
        onEditUserText={(value) => {
          c.setText(value);
          notice('已载入到输入框，可编辑后重发', 'info');
        }}
        onFork={(turnNumber) => void c.forkChat(turnNumber)}
        onOpenTrace={(turnNumber) => {
          c.setTraceFocusTurn(turnNumber ?? null);
          c.setTraceOpen(true);
        }}
        onOpenShareReader={() => {
          c.setShareDrawerOpen(true);
          c.setDrawerOpen(false);
        }}
        onRemoveSideQuestion={(localId) =>
          c.setSideQuestions((previous) =>
            previous.filter((entry) => entry.localId !== localId)
          )
        }
        onQuoteSideAnswer={(answer) => {
          c.appendQuoteText(`> ${answer}\n`);
          notice('已引用旁路快问回答到输入框', 'info');
        }}
      />

      {c.detail?.pendingAskUser ? (
        <div style={{ padding: '0 14px 10px' }}>
          <div className="ask-card" data-request-id={c.detail.pendingAskUser.requestId}>
            <div className="row between wrap">
              <div className="card-title">Agent 正在等待你的选择（ask_user）</div>
              <span className="chip">{c.detail.pendingAskUser.requestId}</span>
            </div>
            {c.detail.pendingAskUser.questions.map((question, index) => {
              const key = question.id ?? `q${index + 1}`;
              const options = question.options ?? [];
              return (
                <div className="ask-question" key={key}>
                  <strong>{question.question}</strong>
                  <div className="ask-options">
                    {options.map((option) => (
                      <button
                        key={option}
                        type="button"
                        className="chip chip-button"
                        disabled={c.askBusy}
                        onClick={() => {
                          if (c.detail?.pendingAskUser) {
                            void c.submitAskUser(c.detail.pendingAskUser, {
                              [key]: question.multiSelect ? [option] : option
                            });
                          }
                        }}
                      >
                        {option}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <ChatComposer
        chatId={selectedId}
        profileId={c.selectedProfileId}
        profiles={c.profiles}
        runtimeId={c.selectedRuntimeId}
        model={c.selectedModel}
        effort={c.selectedEffort}
        runtimes={c.runtimes}
        running={c.detailRunning}
        streaming={c.streaming}
        busy={c.sendBusy}
        compactBusy={c.compactBusy}
        text={c.text}
        onTextChange={c.setText}
        attachments={c.attachments}
        onRemoveAttachment={(path) =>
          c.setAttachments((previous) =>
            previous.filter((attachment) => attachment.path !== path)
          )
        }
        uploadedFiles={c.uploadedFiles}
        onUploadedFilesChange={c.setUploadedFiles}
        onMentionFile={c.addAttachment}
        cwd={c.cwd}
        authMode={props.authMode}
        detail={c.detail}
        queuedInputs={c.detail?.queuedInputs ?? []}
        queueBusy={c.queueBusy}
        onEditQueue={c.editQueue}
        onSteerQueue={c.steerQueue}
        onWithdrawQueue={c.withdrawQueue}
        onSend={c.sendMessage}
        onInterrupt={() => void c.interruptChat(selectedChat)}
        onCompact={() => void c.compactChat()}
        onSideQuestion={c.askSideQuestion}
        onSwitchRuntime={(runtimeId, model, effort) =>
          c.performSwitchRuntime(runtimeId, model, effort, false)
        }
        onResetDefaults={() => void c.resetRuntimeDefaults()}
        onChangeProfile={(nextProfileId) => {
          if (!c.detailRunning) void c.patchChat(selectedId, { profileId: nextProfileId });
        }}
        onChangeAutonomy={(mode) => void c.patchChat(selectedId, { autonomyMode: mode })}
        showAutonomy={c.selectedProfileId === 'manager'}
        autonomyMode={selectedChat.autonomyMode ?? null}
        historyTexts={c.historyTexts}
        permissionMode={selectedChat.permissionMode ?? null}
        onChangePermissionMode={(mode) => c.patchChat(selectedId, { permissionMode: mode })}
      />

      {c.terminalEnabled ? (
        <WorkspaceTerminalDrawer
          open={c.terminalOpen}
          chatId={selectedId}
          cwd={c.cwd}
          authMode={props.authMode}
          height={c.terminalHeight}
          onHeightChange={c.setTerminalHeight}
          onCollapse={() => c.setTerminalOpen(false)}
          onRequestOpen={() => c.setTerminalOpen(true)}
          onQuote={(quoted) => {
            c.appendQuoteText(`\`\`\`\n${quoted}\n\`\`\`\n`);
            notice('已引用终端选中文本到输入框', 'info');
          }}
          onActiveChange={c.setTerminalHasActive}
        />
      ) : null}
    </div>
  );
}

import * as React from 'react';
import { apiRequest, errorMessage } from '../../shared/api';
import type {
  ChatCreateResponse,
  ChatDetailResponse,
  ChatSideQuestionResponse,
  ChatSummary,
  CompactionResponse,
  ShellRecordDto,
  SwitchRuntimeResponse
} from '../../shared/types';
import { askConfirm, notice } from '../../shared/ui';
import type { ChatsPanelProps } from './chatsPanelTypes';
import type { ChatHelpersState } from './useChatPanelHelpers';
import type { ChatSelectionState } from './useChatPanelSelection';
import type { ChatUiState } from './useChatPanelUi';

export function useChatPanelActions(
  selection: ChatSelectionState,
  ui: ChatUiState,
  _helpers: ChatHelpersState,
  props: ChatsPanelProps
) {
  const terminalEnabled = Boolean(
    selection.selectedId &&
      selection.cwd &&
      !selection.isUnbound &&
      props.authMode === 'local_loopback' &&
      !ui.draftMode
  );

  const deleteChat = async (chat: ChatSummary): Promise<void> => {
    const confirmed = await askConfirm({
      title: '彻底删除对话',
      message: `确定彻底删除已归档对话「${chat.title || chat.id}」及其账本吗？此操作不可撤销。`,
      confirmLabel: '彻底删除',
      danger: true
    });
    if (!confirmed) return;
    try {
      await apiRequest('DELETE', selection.chatApiPath(chat.id));
      selection.setChats((previous) => previous.filter((entry) => entry.id !== chat.id));
      if (selection.selectedId === chat.id) {
        selection.selectedIdRef.current = null;
        selection.setSelectedId(null);
        selection.setDetail(null);
        selection.setMobileDetailOpen(false);
        ui.resetTransientForChat();
      }
      notice('对话已彻底删除', 'ok');
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const interruptChat = async (chat: ChatSummary): Promise<void> => {
    try {
      const response = await apiRequest<{ readonly accepted: boolean; readonly reason?: string }>(
        'POST',
        selection.chatApiPath(chat.id, '/interrupt'),
        {}
      );
      notice(
        response.accepted ? '已中断当前回合' : response.reason ?? '当前没有运行中的回合',
        response.accepted ? 'ok' : 'warn'
      );
      if (selection.selectedId === chat.id) await selection.loadDetail(chat.id);
      selection.scheduleListRefresh();
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const createDraftChat = async (): Promise<void> => {
    const firstMessage = ui.draftText.trim();
    if (firstMessage.length === 0 || ui.draftSending) return;
    ui.setDraftSending(true);
    try {
      const payload: Record<string, unknown> = {
        profileId: ui.draftProfileId,
        runtimeId: ui.draftRuntimeId
      };
      if (ui.draftUnbound) {
        payload.unbound = true;
        payload.cwd = null;
      } else if (ui.draftCwd.trim().length > 0) {
        payload.cwd = ui.draftCwd.trim();
      }
      if (ui.draftModel.trim().length > 0) payload.model = ui.draftModel.trim();
      payload.permissionMode =
        ui.draftPermissionMode === 'inherit' ? null : ui.draftPermissionMode;
      const targetMachineId = ui.draftTargetMachineId;
      const targetMachine = targetMachineId
        ? selection.federation.machines.find((machine) => machine.machineId === targetMachineId) ??
          null
        : null;
      const remoteMachineId =
        targetMachine && !targetMachine.isSelf ? targetMachine.machineId : null;
      const createPrefix = remoteMachineId
        ? `/api/m/${encodeURIComponent(remoteMachineId)}`
        : '';
      const created = await apiRequest<ChatCreateResponse>('POST', `${createPrefix}/api/chats`, payload);
      const chatId = created.chat.id;
      const chatWithMachine: ChatSummary = {
        ...created.chat,
        ...(remoteMachineId
          ? {
              machineId: remoteMachineId,
              machineLabel: targetMachine?.alias ?? targetMachine?.label ?? remoteMachineId
            }
          : selection.federation.status
            ? {
                machineId: selection.federation.status.selfMachineId,
                machineLabel: selection.federation.status.selfLabel
              }
            : {})
      };
      selection.rememberChatMachine(chatId, chatWithMachine.machineId ?? null);
      await apiRequest('POST', selection.chatApiPath(chatId, '/messages'), {
        text: firstMessage
      });
      selection.setChats((previous) => [...previous.filter((chat) => chat.id !== chatId), chatWithMachine]);
      ui.setDraftText('');
      ui.setDraftMode(false);
      ui.setAttachments([]);
      ui.setText('');
      selection.setMobileDetailOpen(true);
      selection.selectedIdRef.current = chatId;
      selection.setSelectedId(chatId);
      selection.setDetail(null);
      selection.setHandoffPill(null);
      selection.setTitleDraft(created.chat.title);
      notice('对话已创建并发送首条消息', 'ok');
      await selection.loadDetail(chatId, { establishStream: true });
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setDraftSending(false);
    }
  };

  const openSwitchRuntime = (): void => {
    if (!selection.detail) return;
    ui.setSwitchRuntimeId(selection.detail.state.runtimeId);
    ui.setSwitchModel(selection.detail.state.model ?? '');
    ui.setSwitchOpen(true);
  };

  const performSwitchRuntime = async (
    runtimeId: string,
    model?: string,
    effort?: string,
    fromModal = false
  ): Promise<void> => {
    if (!selection.selectedId) return;
    if (fromModal) ui.setSwitchBusy(true);
    try {
      const payload: Record<string, unknown> = { runtimeId };
      if (model !== undefined && model.trim().length > 0) payload.model = model.trim();
      if (effort !== undefined && effort.trim().length > 0) payload.effort = effort.trim();
      const response = await apiRequest<SwitchRuntimeResponse>(
        'POST',
        selection.chatApiPath(selection.selectedId, '/switch-runtime'),
        payload
      );
      selection.setHandoffPill(response.handoffNotice.message);
      selection.setDetail((previous) =>
        previous
          ? {
              ...previous,
              state: response.state,
              chat: {
                ...previous.chat,
                runtimeId: response.state.runtimeId,
                model: response.state.model,
                turnCount: response.state.turnCount
              }
            }
          : previous
      );
      ui.setSwitchOpen(false);
      notice('运行时已无缝切换，历史消息与轮次保持不变', 'ok');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      if (fromModal) ui.setSwitchBusy(false);
    }
  };

  const resetRuntimeDefaults = async (): Promise<void> => {
    if (!selection.selectedId) return;
    const runtimeId = selection.selectedRuntimeId;
    try {
      const response = await apiRequest<SwitchRuntimeResponse>(
        'POST',
        selection.chatApiPath(selection.selectedId, '/switch-runtime'),
        { runtimeId, resetDefaults: true }
      );
      selection.setDetail((previous) =>
        previous
          ? {
              ...previous,
              state: response.state,
              chat: {
                ...previous.chat,
                runtimeId: response.state.runtimeId,
                model: response.state.model,
                effort: response.state.effort
              }
            }
          : previous
      );
      notice('已恢复运行时默认模型与思考档位', 'info');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const compactChat = async (): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setCompactBusy(true);
    try {
      const response = await apiRequest<CompactionResponse>(
        'POST',
        selection.chatApiPath(selection.selectedId, '/compact'),
        {}
      );
      notice(
        response.accepted
          ? '已手动压缩上下文并写入摘要检查点'
          : response.reason ?? '当前无法压缩',
        response.accepted ? 'ok' : 'warn'
      );
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setCompactBusy(false);
    }
  };

  const sendMessage = async (
    deliveryMode: 'send' | 'queue' | 'steer',
    effectiveText?: string
  ): Promise<void> => {
    if (!selection.selectedId) return;
    const outgoing = (effectiveText ?? ui.text).trim();
    if ((outgoing.length === 0 && ui.uploadedFiles.length === 0) || ui.sendBusy) return;
    ui.setSendBusy(true);
    try {
      if (outgoing.startsWith('!')) {
        const command = outgoing.slice(1).trim();
        if (command.length === 0) {
          notice('请在 ! 后输入本地 Shell 命令', 'warn');
          return;
        }
        const response = await apiRequest<{
          readonly record: ShellRecordDto;
          readonly chat?: ChatSummary;
        }>('POST', selection.chatApiPath(selection.selectedId, '/shell'), { command });
        if (response.record) {
          ui.setShellRecords((previous) => [...previous, response.record]);
        }
        if (response.chat) {
          selection.updateChatInList(response.chat);
          selection.setDetail((previous) =>
            previous ? { ...previous, chat: response.chat! } : previous
          );
        }
        ui.setText('');
        ui.setAttachments([]);
        ui.setUploadedFiles([]);
        notice(`本地 Shell 执行完成（退出码 ${response.record?.exitCode ?? '未知'}）`, 'ok');
        return;
      }
      const payload: Record<string, unknown> = { text: outgoing };
      if (ui.attachments.length > 0) payload.attachments = ui.attachments;
      if (ui.uploadedFiles.length > 0) payload.uploadedFiles = ui.uploadedFiles;
      if (selection.detail?.running && deliveryMode !== 'send') {
        payload.deliveryMode = deliveryMode;
      }
      const response = await apiRequest<Record<string, unknown>>(
        'POST',
        selection.chatApiPath(selection.selectedId, '/messages'),
        payload
      );
      ui.setText('');
      ui.setAttachments([]);
      ui.setUploadedFiles([]);
      if (response.mode === 'started' || response.mode === 'queued') {
        selection.setDetail((previous) => (previous ? { ...previous, running: true } : previous));
      }
      if (response.mode === 'queued') notice('消息已进入排队队列', 'info');
      else if (response.mode === 'steered') notice('已向运行中的回合插话', 'info');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setSendBusy(false);
    }
  };

  const editQueue = async (queueId: string, nextText: string): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setQueueBusy(true);
    try {
      await apiRequest(
        'PATCH',
        selection.chatApiPath(selection.selectedId, `/queue/${encodeURIComponent(queueId)}`),
        { text: nextText }
      );
      notice('已更新排队消息', 'ok');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setQueueBusy(false);
    }
  };

  const steerQueue = async (queueId: string): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setQueueBusy(true);
    try {
      const response = await apiRequest<Record<string, unknown>>(
        'POST',
        selection.chatApiPath(selection.selectedId, `/queue/${encodeURIComponent(queueId)}/steer`),
        {}
      );
      notice(
        response.fallback === true
          ? '当前 CLI 不支持原生 Steer，已中断并立即发送'
          : '已将排队消息立即切入当前回合',
        response.fallback === true ? 'warn' : 'ok'
      );
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setQueueBusy(false);
    }
  };

  const withdrawQueue = async (queueId: string): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setQueueBusy(true);
    try {
      await apiRequest(
        'DELETE',
        selection.chatApiPath(selection.selectedId, `/queue/${encodeURIComponent(queueId)}`)
      );
      notice('已撤回排队消息', 'ok');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setQueueBusy(false);
    }
  };

  const askSideQuestion = async (question: string): Promise<void> => {
    if (!selection.selectedId) return;
    try {
      const result = await apiRequest<ChatSideQuestionResponse>(
        'POST',
        selection.chatApiPath(selection.selectedId, '/side-question'),
        { question }
      );
      ui.setSideQuestions((previous) => [
        ...previous,
        {
          localId: `side-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          result
        }
      ]);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    }
  };

  const submitAskUser = async (
    request: NonNullable<ChatDetailResponse['pendingAskUser']>,
    answers: Record<string, string | string[]>
  ): Promise<void> => {
    if (!selection.selectedId) return;
    ui.setAskBusy(true);
    try {
      await apiRequest(
        'POST',
        selection.chatApiPath(selection.selectedId, `/ask-user/${encodeURIComponent(request.requestId)}`),
        { answers }
      );
      notice('已提交回答，继续执行回合', 'ok');
      await selection.loadDetail(selection.selectedId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      ui.setAskBusy(false);
    }
  };

  const pendingRoleProfileRef = React.useRef<string | null>(null);

  const applyPendingChatProfile = (fallbackProfileId?: string): void => {
    let profileId: string | null = null;
    try {
      const stored = window.localStorage.getItem('sidera.pendingChatProfileId');
      if (typeof stored === 'string' && stored.trim().length > 0) {
        profileId = stored.trim();
      }
      window.localStorage.removeItem('sidera.pendingChatProfileId');
    } catch {
      profileId = null;
    }
    if (profileId === null && fallbackProfileId && fallbackProfileId.trim().length > 0) {
      profileId = fallbackProfileId.trim();
    }
    if (profileId === null) return;
    pendingRoleProfileRef.current = profileId;
    ui.setDraftProfileId(profileId);
    const profile = selection.profiles.find((entry) => entry.id === profileId);
    if (profile) {
      if (profile.preferredRuntimeId) ui.setDraftRuntimeId(profile.preferredRuntimeId);
      if (profile.preferredModel) ui.setDraftModel(profile.preferredModel);
      pendingRoleProfileRef.current = null;
    }
  };

  const openRoleDraft = (fallbackProfileId?: string): void => {
    ui.setDraftMode(true);
    selection.setSelectedId(null);
    selection.selectedIdRef.current = null;
    selection.setDetail(null);
    selection.setMobileDetailOpen(true);
    applyPendingChatProfile(fallbackProfileId);
  };

  React.useEffect(() => {
    if (props.openCreateNonce && props.openCreateNonce > 0) {
      openRoleDraft();
    }
  }, [props.openCreateNonce]);

  React.useEffect(() => {
    const pendingProfileId = pendingRoleProfileRef.current;
    if (!pendingProfileId) return;
    const profile = selection.profiles.find((entry) => entry.id === pendingProfileId);
    if (!profile) return;
    if (profile.preferredRuntimeId) ui.setDraftRuntimeId(profile.preferredRuntimeId);
    if (profile.preferredModel) ui.setDraftModel(profile.preferredModel);
    pendingRoleProfileRef.current = null;
  }, [selection.profiles]);

  React.useEffect(() => {
    const onStartChatWithRole = (event: Event): void => {
      const detail = (
        event as CustomEvent<{ readonly profileId?: string; readonly roleId?: string }>
      ).detail;
      const fallbackProfileId =
        typeof detail?.profileId === 'string' && detail.profileId.trim().length > 0
          ? detail.profileId.trim()
          : typeof detail?.roleId === 'string' && detail.roleId.trim().length > 0
            ? detail.roleId.trim()
            : undefined;
      openRoleDraft(fallbackProfileId);
    };
    window.addEventListener('sidera:start-chat-with-role', onStartChatWithRole);
    return () => window.removeEventListener('sidera:start-chat-with-role', onStartChatWithRole);
  }, [selection.profiles]);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!selection.selectedId) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        ui.setFindOpen(true);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === '`') {
        if (!terminalEnabled) return;
        event.preventDefault();
        ui.setTerminalOpen((previous) => !previous);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selection.selectedId, terminalEnabled]);

  return {
    terminalEnabled,
    deleteChat,
    interruptChat,
    createDraftChat,
    openSwitchRuntime,
    performSwitchRuntime,
    resetRuntimeDefaults,
    compactChat,
    sendMessage,
    editQueue,
    steerQueue,
    withdrawQueue,
    askSideQuestion,
    submitAskUser
  };
}

export type ChatActionsState = ReturnType<typeof useChatPanelActions>;

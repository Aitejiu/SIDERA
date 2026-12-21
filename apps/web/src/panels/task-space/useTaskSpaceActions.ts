import * as React from 'react';
import { apiRequest, errorMessage } from '../../shared/api';
import type { AutonomyMode, TaskSpaceSnapshot } from '../../shared/types';
import { notice } from '../../shared/ui';
import { mergeDemandIntoSnapshot } from './helpers';

export interface UseTaskSpaceActionsOptions {
  readonly snapshot: TaskSpaceSnapshot | null;
  readonly setSnapshot: React.Dispatch<React.SetStateAction<TaskSpaceSnapshot | null>>;
  readonly loadSnapshot: (spaceId: string) => Promise<void>;
  readonly loadSpaces: () => Promise<void>;
  readonly openChatTarget: (chatId: string | null | undefined) => void;
  readonly setBusyKey: React.Dispatch<React.SetStateAction<string | null>>;
  readonly setPromotingId: React.Dispatch<React.SetStateAction<string | null>>;
}

export interface TaskSpaceActions {
  readonly handleOpenManager: () => Promise<void>;
  readonly handleChangeAutonomy: (mode: AutonomyMode) => Promise<void>;
  readonly handleResolvePlan: (
    demandId: string,
    approved: boolean,
    proposalIds: readonly string[],
    note?: string
  ) => Promise<void>;
  readonly handleResolveMerge: (
    demandId: string,
    subtopicId: string | null,
    decision: 'merge' | 'archive' | 'rework',
    feedback?: string
  ) => Promise<void>;
  readonly handleReplyAsk: (demandId: string, askId: string, reply: string) => Promise<void>;
  readonly handlePromoteMemo: (demandId: string) => Promise<void>;
  readonly handleSaveDemand: (
    demandId: string,
    patch: { readonly title: string; readonly briefMarkdown: string }
  ) => Promise<void>;
  readonly handleRecall: (
    subtopicId: string,
    profileId: string,
    prompt?: string
  ) => Promise<void>;
}

export function useTaskSpaceActions(
  options: UseTaskSpaceActionsOptions
): TaskSpaceActions {
  const {
    snapshot,
    setSnapshot,
    loadSnapshot,
    loadSpaces,
    openChatTarget,
    setBusyKey,
    setPromotingId
  } = options;

  const refreshAfterMutation = React.useCallback(
    async (spaceId: string, response?: unknown): Promise<void> => {
      await loadSnapshot(spaceId);
      if (response !== undefined) {
        setSnapshot((previous) => mergeDemandIntoSnapshot(previous, response));
      }
      void loadSpaces();
    },
    [loadSnapshot, loadSpaces, setSnapshot]
  );

  const handleOpenManager = React.useCallback(async (): Promise<void> => {
    if (!snapshot) return;
    const spaceId = snapshot.spaceId;
    setBusyKey('header:manager');
    try {
      let chatId: string | null =
        snapshot.managerChatId ?? snapshot.agentPool?.managerChatId ?? null;
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'POST',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/open-manager`,
          {}
        );
        if (typeof response.chatId === 'string' && response.chatId.length > 0) {
          chatId = response.chatId;
        }
      } catch (error) {
        if (!chatId) throw error;
      }
      if (!chatId) {
        notice('项目总管会话尚未就绪，请稍后重试', 'warn');
        return;
      }
      openChatTarget(chatId);
    } catch (error) {
      notice(errorMessage(error), 'bad');
    } finally {
      setBusyKey(null);
    }
  }, [snapshot, setBusyKey, openChatTarget]);

  const handleChangeAutonomy = React.useCallback(
    async (mode: AutonomyMode): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey('header:autonomy');
      try {
        const response = await apiRequest<TaskSpaceSnapshot>(
          'PATCH',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/autonomy`,
          { autonomyMode: mode }
        );
        if (response && Array.isArray(response.demands)) setSnapshot(response);
        else {
          setSnapshot((previous) =>
            previous
              ? {
                  ...previous,
                  autonomyMode: mode,
                  space: { ...previous.space, autonomyMode: mode }
                }
              : previous
          );
          await loadSnapshot(spaceId);
        }
        await loadSpaces();
        notice('放权模式已同步到项目总管对话', 'ok');
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, setSnapshot, loadSnapshot, loadSpaces]
  );

  const handleResolvePlan = React.useCallback(
    async (
      demandId: string,
      approved: boolean,
      proposalIds: readonly string[],
      note?: string
    ): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey(`awaiting_plan:${demandId}:`);
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'POST',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/demands/${encodeURIComponent(demandId)}/resolve-gate`,
          {
            decision: approved ? 'approve' : 'reject',
            status: approved ? 'approved' : 'rejected',
            ...(approved ? { approvedProposalIds: proposalIds } : {}),
            ...(note ? { feedback: note, resolution: note } : {})
          }
        );
        notice(approved ? '已批准实施方案，项目总管将继续推进' : '已退回方案调整', 'ok');
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, refreshAfterMutation]
  );

  const handleResolveMerge = React.useCallback(
    async (
      demandId: string,
      subtopicId: string | null,
      decision: 'merge' | 'archive' | 'rework',
      feedback?: string
    ): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey(`awaiting_merge:${demandId}:${subtopicId ?? ''}`);
      try {
        const payload: Record<string, unknown> = {
          ...(subtopicId ? { subtopicId } : {}),
          ...(feedback ? { feedback, resolution: feedback, reason: feedback } : {})
        };
        if (decision === 'merge') {
          payload.decision = 'approve';
          payload.status = 'approved';
        } else if (decision === 'archive') {
          payload.decision = 'archive';
          payload.status = 'approved';
          payload.archiveOnly = true;
        } else {
          payload.decision = 'rework';
          payload.status = 'rejected';
        }
        const response = await apiRequest<Record<string, unknown>>(
          'POST',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/demands/${encodeURIComponent(demandId)}/resolve-gate`,
          payload
        );
        notice(
          decision === 'merge'
            ? '已批准并合入本地基础分支'
            : decision === 'archive'
              ? '已仅归档分支（未合入本地主干）'
              : '已退回返工',
          'ok'
        );
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, refreshAfterMutation]
  );

  const handleReplyAsk = React.useCallback(
    async (demandId: string, askId: string, reply: string): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey(`worker_ask:${demandId}:${askId}`);
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'POST',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/demands/${encodeURIComponent(demandId)}/resolve-gate`,
          { decision: 'reply', status: 'answered', reply, askId }
        );
        notice('已回复子任务提问并继续推进', 'ok');
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, refreshAfterMutation]
  );

  const handlePromoteMemo = React.useCallback(
    async (demandId: string): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setPromotingId(demandId);
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'PATCH',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/demands/${encodeURIComponent(demandId)}`,
          { promoteToManager: true }
        );
        notice('已立项交给 Manager 推进', 'ok');
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setPromotingId(null);
      }
    },
    [snapshot, setPromotingId, refreshAfterMutation]
  );

  const handleSaveDemand = React.useCallback(
    async (
      demandId: string,
      patch: { readonly title: string; readonly briefMarkdown: string }
    ): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey(`save-demand:${demandId}`);
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'PATCH',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/demands/${encodeURIComponent(demandId)}`,
          patch
        );
        notice('需求简报已保存', 'ok');
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, refreshAfterMutation]
  );

  const handleRecall = React.useCallback(
    async (subtopicId: string, profileId: string, prompt?: string): Promise<void> => {
      if (!snapshot) return;
      const spaceId = snapshot.spaceId;
      setBusyKey(`recall:${subtopicId}:${profileId}`);
      try {
        const response = await apiRequest<Record<string, unknown>>(
          'POST',
          `/api/task-spaces/${encodeURIComponent(spaceId)}/subtopics/${encodeURIComponent(subtopicId)}/recall`,
          { profileId, ...(prompt ? { prompt } : {}) }
        );
        notice('已捞回返工：Worktree 与原会话已恢复', 'ok');
        await refreshAfterMutation(spaceId, response);
      } catch (error) {
        notice(errorMessage(error), 'bad');
      } finally {
        setBusyKey(null);
      }
    },
    [snapshot, setBusyKey, refreshAfterMutation]
  );

  return {
    handleOpenManager,
    handleChangeAutonomy,
    handleResolvePlan,
    handleResolveMerge,
    handleReplyAsk,
    handlePromoteMemo,
    handleSaveDemand,
    handleRecall
  };
}

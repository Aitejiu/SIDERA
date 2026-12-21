import * as React from 'react';
import { Plus } from 'lucide-react';
import { apiFetch, openSse } from '../../shared/api';
import type {
  AgentPoolProfile,
  AuthMode,
  OrchestrationSseEvent,
  RolesResponse,
  TaskSpaceListResponse,
  TaskSpaceSnapshot,
  TaskSpaceSummary
} from '../../shared/types';
import { EmptyState, Spinner, notice } from '../../shared/ui';
import { WorkbenchContext } from '../../shell/WorkbenchContext';
import { DemandBoardView } from './DemandBoardView';
import { DemandSpaceHeader } from './DemandSpaceHeader';
import { DemandWorkspaceDrawer } from './DemandWorkspaceDrawer';
import { HeroDecisionBand } from './HeroDecisionBand';
import {
  AgentPoolModal,
  ConventionsModal,
  NewDemandModal,
  NewSpaceModal
} from './ProjectConfigModals';
import { TaskSpaceLegacyView } from './TaskSpaceLegacyView';
import { TaskSpaceShelf } from './TaskSpaceShelf';
import {
  deriveDecisions,
  deriveSubtopicsForDemand
} from './helpers';
import { useTaskSpaceActions } from './useTaskSpaceActions';

export interface TaskSpacePanelProps {
  readonly authMode: AuthMode;
  readonly openCreateNonce?: number;
}

export function TaskSpacePanel(props: TaskSpacePanelProps): React.ReactElement {
  const workbench = React.useContext(WorkbenchContext);
  const [spaces, setSpaces] = React.useState<TaskSpaceSummary[]>([]);
  const [loadingSpaces, setLoadingSpaces] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [selectedSpaceId, setSelectedSpaceId] = React.useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = React.useState(false);
  const [snapshot, setSnapshot] = React.useState<TaskSpaceSnapshot | null>(null);
  const [snapshotLoading, setSnapshotLoading] = React.useState(false);
  const [profiles, setProfiles] = React.useState<AgentPoolProfile[]>([]);
  const [selectedDemandId, setSelectedDemandId] = React.useState<string | null>(null);
  const [busyKey, setBusyKey] = React.useState<string | null>(null);
  const [promotingId, setPromotingId] = React.useState<string | null>(null);
  const [newSpaceOpen, setNewSpaceOpen] = React.useState(false);
  const [newDemandOpen, setNewDemandOpen] = React.useState(false);
  const [conventionsOpen, setConventionsOpen] = React.useState(false);
  const [agentPoolOpen, setAgentPoolOpen] = React.useState(false);

  const loadSpaces = React.useCallback(async (): Promise<void> => {
    setLoadingSpaces(true);
    try {
      const response = await apiFetch<TaskSpaceListResponse>('/api/task-spaces');
      setSpaces(response.spaces ?? []);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error), 'bad');
    } finally {
      setLoadingSpaces(false);
    }
  }, []);

  const loadSnapshot = React.useCallback(async (spaceId: string): Promise<void> => {
    setSnapshotLoading(true);
    try {
      const response = await apiFetch<TaskSpaceSnapshot>(
        `/api/task-spaces/${encodeURIComponent(spaceId)}`
      );
      setSnapshot(response);
    } catch (error) {
      notice(error instanceof Error ? error.message : String(error), 'bad');
    } finally {
      setSnapshotLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadSpaces();
    void (async () => {
      try {
        const response = await apiFetch<RolesResponse>('/api/roles');
        setProfiles((response.roles ?? []) as AgentPoolProfile[]);
      } catch {
        // Role catalog is optional for V2 board rendering.
      }
    })();
  }, [loadSpaces]);

  React.useEffect(() => {
    if (props.openCreateNonce && props.openCreateNonce > 0) {
      setNewSpaceOpen(true);
    }
  }, [props.openCreateNonce]);

  React.useEffect(() => {
    if (!selectedSpaceId) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const handle = openSse<OrchestrationSseEvent>(
      `/api/task-spaces/${encodeURIComponent(selectedSpaceId)}/events`,
      (event) => {
        if (
          event.kind === 'seat_text_delta' ||
          event.kind === 'seat_tool_call' ||
          event.kind === 'seat_status'
        ) {
          return;
        }
        if (refreshTimer !== null) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          void loadSnapshot(selectedSpaceId);
          void loadSpaces();
        }, 160);
      }
    );
    return () => {
      handle.close();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
    };
  }, [selectedSpaceId, loadSnapshot, loadSpaces]);

  const selectSpace = (space: TaskSpaceSummary): void => {
    setSelectedSpaceId(space.spaceId);
    setMobileDetailOpen(true);
    setSnapshot(null);
    setSelectedDemandId(null);
    void loadSnapshot(space.spaceId);
  };

  const openChatTarget = React.useCallback(
    (chatId: string | null | undefined): void => {
      if (!chatId) return;
      try {
        window.localStorage.setItem('sidera.pendingChatId', chatId);
        window.dispatchEvent(new CustomEvent('sidera:open-chat', { detail: { chatId } }));
      } catch {
        // Best-effort event dispatch for chat tab handoff.
      }
      if (workbench) {
        workbench.setActiveSection('chats');
      } else {
        try {
          const navButton = document.querySelector('nav.rail button[aria-label="对话"]');
          if (navButton instanceof HTMLElement) navButton.click();
        } catch {
          // Standalone panel rendering has no workbench shell.
        }
      }
    },
    [workbench]
  );

  const actions = useTaskSpaceActions({
    snapshot,
    setSnapshot,
    loadSnapshot,
    loadSpaces,
    openChatTarget,
    setBusyKey,
    setPromotingId
  });

  const mergedProfiles = React.useMemo<readonly AgentPoolProfile[]>(() => {
    const map = new Map<string, AgentPoolProfile>();
    for (const profile of profiles) map.set(profile.id, profile);
    for (const profile of snapshot?.agentPool?.availableProfiles ?? []) {
      map.set(profile.id, profile);
    }
    return [...map.values()];
  }, [profiles, snapshot?.agentPool?.availableProfiles]);

  const filteredSpaces = React.useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return spaces;
    return spaces.filter(
      (space) =>
        space.title.toLowerCase().includes(keyword) ||
        space.projectPath.toLowerCase().includes(keyword)
    );
  }, [spaces, query]);

  const isLegacySnapshot =
    snapshot !== null &&
    snapshot.demands === undefined &&
    snapshot.conventions === undefined;

  const decisions = React.useMemo(
    () => (snapshot && !isLegacySnapshot ? deriveDecisions(snapshot) : []),
    [snapshot, isLegacySnapshot]
  );

  const selectedDemand = React.useMemo(() => {
    if (!snapshot || !selectedDemandId) return null;
    const demand =
      snapshot.demands?.find((entry) => entry.demandId === selectedDemandId) ?? null;
    if (!demand) return null;
    return {
      ...demand,
      subtopics: deriveSubtopicsForDemand(demand, snapshot.subtopics)
    };
  }, [snapshot, selectedDemandId]);

  const activeDemands = React.useMemo(
    () =>
      (snapshot?.demands ?? []).filter(
        (demand) =>
          demand.status === 'awaiting_plan' ||
          demand.status === 'in_progress' ||
          demand.status === 'awaiting_merge'
      ),
    [snapshot?.demands]
  );

  const selectedSpaceSummary =
    spaces.find((space) => space.spaceId === selectedSpaceId) ?? null;
  const managerRunning =
    snapshot?.managerRunning ??
    snapshot?.managerChat?.running ??
    snapshot?.agentPool?.managerChatRunning ??
    selectedSpaceSummary?.managerChatRunning ??
    false;
  const inboxCount = snapshot?.inboxCount ?? 0;

  return (
    <>
      <div className={`panel-split ${mobileDetailOpen ? 'mobile-detail-open' : ''}`}>
        <TaskSpaceShelf
          spaces={filteredSpaces}
          loadingSpaces={loadingSpaces}
          query={query}
          onQueryChange={setQuery}
          selectedSpaceId={selectedSpaceId}
          onSelectSpace={selectSpace}
          onOpenNewSpace={() => setNewSpaceOpen(true)}
        />

        <section className="panel-detail">
          {!selectedSpaceId || !snapshot ? (
            <>
              <div className="detail-head">
                <div className="detail-title-row">
                  <div className="detail-title-block">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <h2>多智能体项目任务空间</h2>
                    </div>
                    <div className="detail-subtitle">
                      <span>
                        项目总管协同 · Parallel Demand Space V2 · 同分支多轮 Worktree 复用与捞回
                      </span>
                    </div>
                  </div>
                  <div className="detail-actions">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => setNewSpaceOpen(true)}
                    >
                      <Plus size={14} aria-hidden="true" />
                      新建任务空间
                    </button>
                  </div>
                </div>
              </div>
              <div className="detail-body">
                {snapshotLoading || loadingSpaces ? (
                  <Spinner label="加载任务空间…" />
                ) : (
                  <EmptyState
                    title="选择或新建任务空间"
                    hint="与项目总管对话推进需求，或点击 [+ 新需求] 选择立项、备忘与子任务三去向。"
                    action={
                      <button
                        type="button"
                        className="btn primary"
                        onClick={() => setNewSpaceOpen(true)}
                      >
                        新建任务空间
                      </button>
                    }
                  />
                )}
              </div>
            </>
          ) : isLegacySnapshot ? (
            <>
              <div className="task-top-bar">
                <div className="detail-title-row">
                  <div className="detail-title-block grow">
                    <div className="row wrap">
                      <button
                        type="button"
                        className="btn ghost sm mobile-back"
                        onClick={() => setMobileDetailOpen(false)}
                      >
                        ‹ 返回
                      </button>
                      <h2>{snapshot.space.title}</h2>
                    </div>
                  </div>
                </div>
              </div>
              <div className="detail-body">
                <TaskSpaceLegacyView
                  snapshot={snapshot}
                  spaceId={snapshot.spaceId}
                  onReload={async () => {
                    await loadSnapshot(snapshot.spaceId);
                    await loadSpaces();
                  }}
                />
              </div>
            </>
          ) : (
            <div className="tsv2-detail">
              <DemandSpaceHeader
                snapshot={snapshot}
                managerRunning={managerRunning}
                inboxCount={inboxCount}
                busy={busyKey === 'header:manager' || busyKey === 'header:autonomy'}
                onOpenManager={() => void actions.handleOpenManager()}
                onChangeAutonomy={(mode) => void actions.handleChangeAutonomy(mode)}
                onOpenConventions={() => setConventionsOpen(true)}
                onOpenAgentPool={() => setAgentPoolOpen(true)}
                onOpenNewDemand={() => setNewDemandOpen(true)}
                onRefresh={() => {
                  void loadSnapshot(snapshot.spaceId);
                  void loadSpaces();
                }}
                onBackMobile={() => setMobileDetailOpen(false)}
              />
              <div className="detail-body tsv2-body">
                {snapshotLoading ? <Spinner label="刷新需求空间…" /> : null}
                <HeroDecisionBand
                  spaceId={snapshot.spaceId}
                  decisions={decisions}
                  busyKey={busyKey}
                  onResolvePlan={(demandId, approved, proposalIds, note) =>
                    void actions.handleResolvePlan(demandId, approved, proposalIds, note)
                  }
                  onResolveMerge={(demandId, subtopicId, decision, feedback) =>
                    void actions.handleResolveMerge(demandId, subtopicId, decision, feedback)
                  }
                  onReplyAsk={(demandId, askId, reply) =>
                    void actions.handleReplyAsk(demandId, askId, reply)
                  }
                  onOpenChat={openChatTarget}
                />
                {selectedDemand ? (
                  <DemandWorkspaceDrawer
                    spaceId={snapshot.spaceId}
                    demand={selectedDemand}
                    subtopics={snapshot.subtopics ?? []}
                    profiles={mergedProfiles}
                    busyKey={busyKey}
                    onBack={() => setSelectedDemandId(null)}
                    onSaveDemand={(demandId, patch) =>
                      void actions.handleSaveDemand(demandId, patch)
                    }
                    onOpenChat={openChatTarget}
                    onRecall={(subtopicId, profileId, prompt) =>
                      void actions.handleRecall(subtopicId, profileId, prompt)
                    }
                  />
                ) : (
                  <DemandBoardView
                    demands={snapshot.demands ?? []}
                    profiles={mergedProfiles}
                    promotingId={promotingId}
                    onOpenDemand={(demandId) => setSelectedDemandId(demandId)}
                    onPromoteMemo={(demandId) => void actions.handlePromoteMemo(demandId)}
                  />
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      <NewSpaceModal
        open={newSpaceOpen}
        onClose={() => setNewSpaceOpen(false)}
        onCreated={async (created) => {
          setNewSpaceOpen(false);
          setSnapshot(created);
          setSelectedSpaceId(created.spaceId);
          setMobileDetailOpen(true);
          await loadSpaces();
        }}
      />

      {snapshot && !isLegacySnapshot ? (
        <>
          <NewDemandModal
            open={newDemandOpen}
            spaceId={snapshot.spaceId}
            activeDemands={activeDemands}
            onClose={() => setNewDemandOpen(false)}
            onCreated={async () => {
              await loadSnapshot(snapshot.spaceId);
              await loadSpaces();
            }}
          />
          <ConventionsModal
            open={conventionsOpen}
            spaceId={snapshot.spaceId}
            conventions={snapshot.conventions}
            onClose={() => setConventionsOpen(false)}
            onSaved={async () => {
              await loadSnapshot(snapshot.spaceId);
              await loadSpaces();
            }}
          />
          <AgentPoolModal
            open={agentPoolOpen}
            spaceId={snapshot.spaceId}
            snapshot={snapshot}
            profiles={mergedProfiles}
            onClose={() => setAgentPoolOpen(false)}
            onSaved={async () => {
              await loadSnapshot(snapshot.spaceId);
              await loadSpaces();
            }}
          />
        </>
      ) : null}
    </>
  );
}

export default TaskSpacePanel;

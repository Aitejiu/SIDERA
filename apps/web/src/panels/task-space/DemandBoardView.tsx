import * as React from 'react';
import { ArrowRight, GitBranch, List, LayoutGrid } from 'lucide-react';
import type {
  AgentPoolProfile,
  DemandStatus,
  TaskSpaceDemand
} from '../../shared/types';
import { Avatar, EmptyState } from '../../shared/ui';
import { DEMAND_STATUS_LABELS, statusChipClass } from './helpers';

export interface DemandBoardViewProps {
  readonly demands: readonly TaskSpaceDemand[];
  readonly profiles: readonly AgentPoolProfile[];
  readonly promotingId: string | null;
  readonly onOpenDemand: (demandId: string) => void;
  readonly onPromoteMemo: (demandId: string) => void;
}

type DemandTabId = 'active' | 'memo' | 'history';

const TAB_ITEMS: readonly { readonly id: DemandTabId; readonly label: string }[] = [
  { id: 'active', label: '进行中' },
  { id: 'memo', label: '待整理备忘' },
  { id: 'history', label: '已完结历史' }
];

const ACTIVE_STATUSES: readonly DemandStatus[] = [
  'awaiting_plan',
  'in_progress',
  'awaiting_merge'
];

function demandMatchesTab(demand: TaskSpaceDemand, tab: DemandTabId): boolean {
  if (tab === 'memo') return demand.status === 'memo';
  if (tab === 'history') return demand.status === 'done' || demand.status === 'archived';
  return ACTIVE_STATUSES.includes(demand.status);
}

function ParticipantStack(props: {
  readonly participants: readonly string[];
  readonly profilesById: ReadonlyMap<string, AgentPoolProfile>;
}): React.ReactElement {
  if (props.participants.length === 0) {
    return <span className="small muted">尚未派发角色</span>;
  }
  return (
    <span className="tsv2-avatar-stack" aria-label={`参与智能体 ${props.participants.length} 个`}>
      {props.participants.map((profileId) => {
        const profile = props.profilesById.get(profileId);
        return (
          <span className="tsv2-avatar-slot" key={profileId} title={profile?.name ?? profileId}>
            <Avatar
              avatar={profile?.avatar ?? undefined}
              name={profile?.name ?? profileId}
              size={24}
            />
          </span>
        );
      })}
    </span>
  );
}

function DemandCard(props: {
  readonly demand: TaskSpaceDemand;
  readonly profilesById: ReadonlyMap<string, AgentPoolProfile>;
  readonly promoting: boolean;
  readonly onOpenDemand: (demandId: string) => void;
  readonly onPromoteMemo: (demandId: string) => void;
  readonly compact?: boolean;
}): React.ReactElement {
  const { demand } = props;
  const branchCount = demand.subtopics?.length ?? demand.subtopicIds?.length ?? 0;
  const participants = demand.participants ?? [];
  const nextStep = demand.nextStepSummary ?? '下一步：项目总管 · 拆解并派发子任务';
  return (
    <article
      className={`tsv2-demand-card ${props.compact ? 'compact' : ''}`}
      data-demand-id={demand.demandId}
      data-demand-status={demand.status}
    >
      <button
        type="button"
        className="tsv2-demand-main"
        onClick={() => props.onOpenDemand(demand.demandId)}
      >
        <span className="tsv2-demand-title-row">
          <span className="tsv2-demand-title">{demand.title}</span>
          <span className={statusChipClass(demand.status)}>
            {DEMAND_STATUS_LABELS[demand.status] ?? demand.status}
          </span>
        </span>
        {demand.goal && demand.goal !== demand.title ? (
          <span className="small muted tsv2-demand-goal">{demand.goal}</span>
        ) : null}
        <span className="tsv2-demand-meta">
          <ParticipantStack participants={participants} profilesById={props.profilesById} />
          <span className="tsv2-chip">
            <GitBranch size={12} aria-hidden="true" />
            {branchCount} 个子话题分支
          </span>
          {demand.parentDemandId ? <span className="tsv2-chip">子任务</span> : null}
          {demand.status === 'archived' ? <span className="tsv2-chip muted">只读保护</span> : null}
        </span>
        <span className="tsv2-next-step">
          <ArrowRight size={13} aria-hidden="true" />
          <span>{nextStep}</span>
        </span>
      </button>
      {demand.status === 'memo' ? (
        <div className="tsv2-demand-actions">
          <button
            type="button"
            className="btn primary sm"
            disabled={props.promoting}
            onClick={() => props.onPromoteMemo(demand.demandId)}
          >
            {props.promoting ? '立项中…' : '立项交给 Manager'}
          </button>
        </div>
      ) : null}
    </article>
  );
}

export function DemandBoardView(props: DemandBoardViewProps): React.ReactElement {
  const [activeTab, setActiveTab] = React.useState<DemandTabId>('active');
  const [viewMode, setViewMode] = React.useState<'list' | 'board'>('list');
  const profilesById = React.useMemo(() => {
    const map = new Map<string, AgentPoolProfile>();
    for (const profile of props.profiles) map.set(profile.id, profile);
    return map;
  }, [props.profiles]);

  const counts = React.useMemo(() => {
    const result: Record<DemandTabId, number> = { active: 0, memo: 0, history: 0 };
    for (const demand of props.demands) {
      if (demandMatchesTab(demand, 'active')) result.active += 1;
      else if (demandMatchesTab(demand, 'memo')) result.memo += 1;
      else result.history += 1;
    }
    return result;
  }, [props.demands]);

  const visibleDemands = React.useMemo(
    () =>
      props.demands
        .filter((demand) => demandMatchesTab(demand, activeTab))
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')),
    [props.demands, activeTab]
  );

  const boardColumns = React.useMemo(() => {
    if (activeTab === 'memo') {
      return [{ key: 'memo', title: '待整理备忘', demands: visibleDemands }];
    }
    if (activeTab === 'history') {
      return [
        {
          key: 'done',
          title: '已完结',
          demands: visibleDemands.filter((demand) => demand.status === 'done')
        },
        {
          key: 'archived',
          title: '已归档',
          demands: visibleDemands.filter((demand) => demand.status === 'archived')
        }
      ];
    }
    return [
      {
        key: 'awaiting_plan',
        title: '待批准方案',
        demands: visibleDemands.filter((demand) => demand.status === 'awaiting_plan')
      },
      {
        key: 'in_progress',
        title: '推进中',
        demands: visibleDemands.filter((demand) => demand.status === 'in_progress')
      },
      {
        key: 'awaiting_merge',
        title: '待审批合入',
        demands: visibleDemands.filter((demand) => demand.status === 'awaiting_merge')
      }
    ];
  }, [activeTab, visibleDemands]);

  return (
    <section className="tsv2-board-view" aria-label="需求列表与看板">
      <div className="tsv2-board-toolbar">
        <div className="tsv2-tabs" role="tablist" aria-label="需求分类">
          {TAB_ITEMS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-label={tab.label}
              aria-selected={activeTab === tab.id}
              className={`tsv2-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="tsv2-tab-count">{counts[tab.id]}</span>
            </button>
          ))}
        </div>
        <div className="tsv2-view-toggle" role="group" aria-label="视图切换">
          <button
            type="button"
            className={`btn ghost sm ${viewMode === 'list' ? 'active' : ''}`}
            aria-pressed={viewMode === 'list'}
            onClick={() => setViewMode('list')}
          >
            <List size={13} aria-hidden="true" />
            列表
          </button>
          <button
            type="button"
            className={`btn ghost sm ${viewMode === 'board' ? 'active' : ''}`}
            aria-pressed={viewMode === 'board'}
            onClick={() => setViewMode('board')}
          >
            <LayoutGrid size={13} aria-hidden="true" />
            看板
          </button>
        </div>
      </div>

      {visibleDemands.length === 0 ? (
        <EmptyState
          title={activeTab === 'memo' ? '暂无待整理备忘' : activeTab === 'history' ? '暂无已完结需求' : '暂无进行中需求'}
          hint="点击右上角「+ 新需求」通过 Manager 立项、记入备忘或挂为子任务。"
        />
      ) : viewMode === 'list' ? (
        <div className="tsv2-demand-list">
          {visibleDemands.map((demand) => (
            <DemandCard
              key={demand.demandId}
              demand={demand}
              profilesById={profilesById}
              promoting={props.promotingId === demand.demandId}
              onOpenDemand={props.onOpenDemand}
              onPromoteMemo={props.onPromoteMemo}
            />
          ))}
        </div>
      ) : (
        <div className="tsv2-board-columns">
          {boardColumns.map((column) => (
            <div className="tsv2-board-column" key={column.key}>
              <div className="tsv2-board-column-head">
                <span>{column.title}</span>
                <span className="tsv2-tab-count">{column.demands.length}</span>
              </div>
              <div className="tsv2-board-column-body">
                {column.demands.length === 0 ? (
                  <span className="small muted">暂无需求</span>
                ) : (
                  column.demands.map((demand) => (
                    <DemandCard
                      key={demand.demandId}
                      demand={demand}
                      profilesById={profilesById}
                      promoting={props.promotingId === demand.demandId}
                      onOpenDemand={props.onOpenDemand}
                      onPromoteMemo={props.onPromoteMemo}
                      compact
                    />
                  ))
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export default DemandBoardView;

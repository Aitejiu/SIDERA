import * as React from 'react';
import {
  BookOpen,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldCheck,
  Users
} from 'lucide-react';
import { formatTime, shortPath } from '../../shared/format';
import type {
  AutonomyMode,
  TaskSpaceSnapshot
} from '../../shared/types';
import { Pick, type PickOption } from '../../shared/ui';
import { AUTONOMY_OPTIONS } from './helpers';

export interface DemandSpaceHeaderProps {
  readonly snapshot: TaskSpaceSnapshot;
  readonly managerRunning: boolean;
  readonly inboxCount: number;
  readonly busy: boolean;
  readonly onOpenManager: () => void;
  readonly onChangeAutonomy: (mode: AutonomyMode) => void;
  readonly onOpenConventions: () => void;
  readonly onOpenAgentPool: () => void;
  readonly onOpenNewDemand: () => void;
  readonly onRefresh: () => void;
  readonly onBackMobile?: () => void;
}

const AUTONOMY_PICK_OPTIONS: readonly PickOption<AutonomyMode>[] = AUTONOMY_OPTIONS.map(
  (option) => ({
    value: option.value,
    label: option.label,
    description: option.description
  })
);

export function DemandSpaceHeader(props: DemandSpaceHeaderProps): React.ReactElement {
  const { snapshot } = props;
  const autonomyMode: AutonomyMode = snapshot.autonomyMode ?? 'plan_then_merge_gate';
  const documents =
    snapshot.conventions?.documents ?? snapshot.conventions?.detectedDocuments ?? [];
  const managerChatId =
    snapshot.managerChatId ?? snapshot.agentPool?.managerChatId ?? null;
  const managerTitle = snapshot.managerChat?.title ?? '项目总管';
  const unreadAt = snapshot.managerChat?.unreadCompletedAt ?? null;
  const hasUnread = Boolean(unreadAt);
  const managerBusy = props.managerRunning || Boolean(snapshot.managerChat?.running);
  const demandCount = snapshot.demands?.length ?? 0;

  return (
    <header className="tsv2-header" aria-label="项目总管与需求空间顶栏">
      <div className="tsv2-header-main">
        <div className="tsv2-title-row">
          {props.onBackMobile ? (
            <button
              type="button"
              className="btn ghost sm mobile-back"
              onClick={props.onBackMobile}
            >
              ‹ 返回
            </button>
          ) : null}
          <div className="tsv2-title-block">
            <div className="row wrap tsv2-title-line">
              <h2>{snapshot.space.title}</h2>
              <span className="tsv2-chip accent">需求 {demandCount}</span>
              {managerBusy ? (
                <span className="tsv2-chip ok tsv2-running-chip">
                  <span className="tsv2-pulse" aria-hidden="true" />
                  总管运行中
                </span>
              ) : null}
              {hasUnread ? (
                <span className="tsv2-chip warn">总管有新回执</span>
              ) : null}
            </div>
            <div className="tsv2-subtitle">
              <span className="mono truncate" title={snapshot.space.projectPath}>
                {shortPath(snapshot.space.projectPath, 52)}
              </span>
              {documents.length > 0 ? (
                <span className="tsv2-doc-anchors" aria-label="已识别项目文档">
                  {documents.map((doc) => (
                    <span className="tsv2-chip doc" key={doc}>
                      {doc}
                    </span>
                  ))}
                </span>
              ) : (
                <span className="small muted">尚未识别项目规约文档</span>
              )}
            </div>
          </div>
        </div>
        <div className="tsv2-header-actions">
          <button
            type="button"
            className="btn primary tsv2-manager-btn"
            disabled={props.busy}
            onClick={props.onOpenManager}
          >
            <span
              className={`tsv2-manager-dot ${managerBusy ? 'running' : ''}`}
              aria-hidden="true"
            />
            <MessageSquare size={14} aria-hidden="true" />
            打开 Manager 对话
          </button>
          <button
            type="button"
            className="btn subtle"
            disabled={props.busy}
            onClick={props.onOpenConventions}
          >
            <BookOpen size={14} aria-hidden="true" />
            项目资料与红线
          </button>
          <button
            type="button"
            className="btn subtle"
            disabled={props.busy}
            onClick={props.onOpenAgentPool}
          >
            <Users size={14} aria-hidden="true" />
            智能体池与总管
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={props.busy}
            onClick={props.onOpenNewDemand}
          >
            <Plus size={14} aria-hidden="true" />
            + 新需求
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-label="刷新需求空间"
            title="刷新需求空间"
            disabled={props.busy}
            onClick={props.onRefresh}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="tsv2-header-sub">
        <div className="tsv2-autonomy-pick">
          <label className="small muted tsv2-inline-label">
            <ShieldCheck size={13} aria-hidden="true" />
            放权模式
          </label>
          <Pick<AutonomyMode>
            ariaLabel="放权模式"
            value={autonomyMode}
            options={AUTONOMY_PICK_OPTIONS}
            disabled={props.busy}
            onChange={props.onChangeAutonomy}
          />
        </div>
        <div className="tsv2-manager-meta">
          <span className="small muted truncate">
            {managerChatId ? `${managerTitle} · ${managerChatId.slice(0, 12)}` : '尚未打开总管会话'}
          </span>
          {props.inboxCount > 0 ? (
            <span className="tsv2-chip warn" data-testid="manager-inbox-hint">
              后台信箱 {props.inboxCount} 条待处理
            </span>
          ) : null}
          {hasUnread && unreadAt ? (
            <span className="small muted">最近回执 {formatTime(unreadAt)}</span>
          ) : null}
        </div>
      </div>
    </header>
  );
}

export default DemandSpaceHeader;

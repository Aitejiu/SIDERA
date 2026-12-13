import { LayoutList } from 'lucide-react';

import {
  dispatchTaskSpaceNavigate,
  findSummaryForProject,
  useProjectTaskSummaries
} from './api.js';
import './task-space.css';

export interface ProjectTaskSpaceNavSlotProps {
  readonly projectPath: string;
  readonly projectLabel?: string;
  readonly active?: boolean;
  readonly onOpen?: (projectPath: string) => void;
}

export function ProjectTaskSpaceNavSlot({
  projectPath,
  projectLabel,
  active = false,
  onOpen
}: ProjectTaskSpaceNavSlotProps) {
  const summaries = useProjectTaskSummaries();
  const summary = findSummaryForProject(summaries, projectPath);
  const hasTasks = summary !== undefined && summary.total > 0;

  const ariaLabel = projectLabel
    ? `打开 ${projectLabel} 的任务空间`
    : '打开项目任务空间';

  return (
    <button
      type="button"
      className={`ts-nav-slot${active ? ' is-active' : ''}`}
      data-task-space-project={projectPath}
      aria-label={ariaLabel}
      aria-current={active ? 'page' : undefined}
      title={projectPath}
      onClick={() => {
        if (onOpen !== undefined) {
          onOpen(projectPath);
        } else {
          dispatchTaskSpaceNavigate({ kind: 'board', project: projectPath });
        }
      }}
    >
      <LayoutList size={13} className="ts-nav-slot__icon" aria-hidden="true" />
      <span className="ts-nav-slot__label">任务空间</span>
      {hasTasks ? (
        <span className="ts-nav-slot__pills">
          {summary.needsMe > 0 ? (
            <span className="ts-nav-slot__pill ts-nav-slot__pill--needs-me">
              待处理 {summary.needsMe}
            </span>
          ) : null}
          {summary.inProgress > 0 ? (
            <span className="ts-nav-slot__pill ts-nav-slot__pill--running">
              运行 {summary.inProgress}
            </span>
          ) : null}
          {summary.needsMe === 0 && summary.inProgress === 0 ? (
            <span className="ts-nav-slot__pill ts-nav-slot__pill--muted">
              {summary.done}/{summary.total}
            </span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

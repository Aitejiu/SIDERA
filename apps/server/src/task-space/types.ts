import type {
  ProjectTaskBoardView,
  ProjectTaskSpace,
  UpdateProjectBoardInput
} from './contracts.js';

export const PROJECT_MILESTONE_STATUSES = [
  'planned',
  'active',
  'verified',
  'locked_pass'
] as const;
export type ProjectMilestoneStatus = (typeof PROJECT_MILESTONE_STATUSES)[number];

export const PROJECT_OVERVIEW_LIMITS = {
  maxSummaryBytes: 32 * 1024,
  maxMilestones: 50,
  maxMilestoneTitleChars: 160,
  maxMilestoneSummaryBytes: 2 * 1024,
  maxNotes: 100,
  maxNoteTextChars: 2000,
  maxNoteTextBytes: 8 * 1024,
  maxItemIdChars: 64,
  maxTimestampChars: 64
} as const;

export interface ProjectMilestone {
  readonly id: string;
  readonly title: string;
  readonly status: ProjectMilestoneStatus;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly summary?: string;
  readonly updatedAt: string;
}

export interface ProjectMilestoneInput {
  readonly id?: string;
  readonly title: string;
  readonly status: ProjectMilestoneStatus;
  readonly branch?: string | null;
  readonly commitSha?: string | null;
  readonly summary?: string | null;
  readonly updatedAt?: string;
}

export interface ProjectMemoNote {
  readonly id: string;
  readonly text: string;
  readonly resolved: boolean;
  readonly createdAt: string;
}

export interface ProjectMemoNoteInput {
  readonly id?: string;
  readonly text: string;
  readonly resolved?: boolean;
  readonly createdAt?: string;
}

export interface ProjectOverview {
  readonly summary: string;
  readonly milestones: readonly ProjectMilestone[];
  readonly notes: readonly ProjectMemoNote[];
}

export interface ProjectOverviewPatch {
  readonly summary?: string;
  readonly milestones?: readonly ProjectMilestoneInput[];
  readonly notes?: readonly ProjectMemoNoteInput[];
}

export const DEFAULT_PROJECT_OVERVIEW: ProjectOverview = {
  summary: '',
  milestones: [],
  notes: []
};

export interface ProjectProgressMetrics {
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly verifiedTasks: number;
  readonly failedTasks: number;
  readonly awaitingSignoffTasks: number;
  readonly completionRate: number;
  readonly verificationRate: number;
  readonly milestonesTotal: number;
  readonly milestonesCompleted: number;
  readonly milestonesLocked: number;
  readonly openNotes: number;
  readonly resolvedNotes: number;
}

export interface ProjectPanoramaBranch {
  readonly key: string;
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly isBase: boolean;
  readonly isCurrent: boolean;
  readonly worktreePaths: readonly string[];
  readonly latestCommitSha: string | null;
  readonly latestUpdatedAt: string;
  readonly taskIds: readonly string[];
  readonly chatIds: readonly string[];
  readonly taskCount: number;
  readonly doneCount: number;
  readonly verifiedCount: number;
  readonly failedCount: number;
  readonly needsMeCount: number;
  readonly runningCount: number;
}

export interface ProjectPanorama {
  readonly baseBranch: string;
  readonly progress: ProjectProgressMetrics;
  readonly branches: readonly ProjectPanoramaBranch[];
}

export interface ProjectTaskSpaceWithOverview extends ProjectTaskSpace {
  readonly projectOverview: ProjectOverview;
}

export interface ProjectTaskBoardViewWithHome extends Omit<ProjectTaskBoardView, 'space'> {
  readonly space: ProjectTaskSpaceWithOverview;
  readonly projectOverview: ProjectOverview;
  readonly panorama: ProjectPanorama;
}

export interface UpdateProjectBoardWithOverviewInput extends UpdateProjectBoardInput {
  readonly projectOverview?: ProjectOverviewPatch;
}

export function isProjectMilestoneStatus(value: unknown): value is ProjectMilestoneStatus {
  return (
    typeof value === 'string' &&
    (PROJECT_MILESTONE_STATUSES as readonly string[]).includes(value)
  );
}

export function hasProjectOverviewContent(overview: ProjectOverview): boolean {
  return (
    overview.summary.trim() !== '' ||
    overview.milestones.length > 0 ||
    overview.notes.length > 0
  );
}

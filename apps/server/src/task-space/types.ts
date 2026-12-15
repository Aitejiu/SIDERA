import {
  DEFAULT_PROJECT_CONVENTIONS,
  hasNonDefaultConventions as hasBaseNonDefaultConventions,
  type ProjectConventions,
  type ProjectTaskBoardView,
  type ProjectTaskSpace,
  type ProjectTaskSpaceSummary,
  type UpdateProjectBoardInput
} from './contracts.js';

export const AUTONOMY_MODES = [
  'plan_then_merge_gate',
  'auto_until_merge_gate',
  'full_local_auto'
] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];
export const DEFAULT_AUTONOMY_MODE: AutonomyMode = 'plan_then_merge_gate';

export const WORKSTREAM_GATE_STATES = [
  'active',
  'awaiting_plan_approval',
  'awaiting_merge_approval',
  'merged_archived'
] as const;
export type WorkstreamGateState = (typeof WORKSTREAM_GATE_STATES)[number];

export const WORKSTREAM_GATE_ACTIONS = [
  'request_plan',
  'approve_plan',
  'request_merge',
  'approve_merge',
  'rework',
  'set_isolated',
  'archive',
  'unarchive'
] as const;
export type WorkstreamGateAction = (typeof WORKSTREAM_GATE_ACTIONS)[number];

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
  maxWorkstreams: 100,
  maxWorkstreamKeyChars: 160,
  maxWorkstreamTitleChars: 160,
  maxWorkstreamSummaryBytes: 8 * 1024,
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

export interface ProjectWorkstreamRecord {
  readonly key: string; // e.g. 'branch:feat/foo' or 'subtopic:bar'
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly title: string;
  readonly gateState: WorkstreamGateState;
  readonly isolatedExperiment: boolean;
  readonly planSummary: string;
  readonly mergeSummary: string;
  readonly updatedAt: string;
  readonly archivedAt: string | null;
}

export interface ProjectWorkstreamInput {
  readonly key?: string;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly title?: string;
  readonly gateState?: WorkstreamGateState;
  readonly isolatedExperiment?: boolean;
  readonly planSummary?: string;
  readonly mergeSummary?: string;
  readonly updatedAt?: string;
  readonly archivedAt?: string | null;
}

export interface WorkstreamGateInput {
  readonly project?: string;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly title?: string;
  readonly action: WorkstreamGateAction;
  readonly summary?: string;
  readonly isolatedExperiment?: boolean;
  readonly expectedRevision?: number;
}

export interface ProjectOverview {
  readonly summary: string;
  readonly milestones: readonly ProjectMilestone[];
  readonly notes: readonly ProjectMemoNote[];
  readonly workstreams: readonly ProjectWorkstreamRecord[];
}

export interface ProjectOverviewPatch {
  readonly summary?: string;
  readonly milestones?: readonly ProjectMilestoneInput[];
  readonly notes?: readonly ProjectMemoNoteInput[];
  readonly workstreams?: readonly ProjectWorkstreamInput[];
}

export const DEFAULT_PROJECT_OVERVIEW: ProjectOverview = {
  summary: '',
  milestones: [],
  notes: [],
  workstreams: []
};

export interface ProjectConventionsWithAutonomy extends ProjectConventions {
  readonly autonomyMode: AutonomyMode;
}

export const DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY: ProjectConventionsWithAutonomy = {
  ...DEFAULT_PROJECT_CONVENTIONS,
  autonomyMode: DEFAULT_AUTONOMY_MODE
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

export interface ProjectTaskSpaceWithOverview extends Omit<ProjectTaskSpace, 'conventions'> {
  readonly conventions: ProjectConventionsWithAutonomy;
  readonly projectOverview: ProjectOverview;
}

export interface ProjectTaskBoardViewWithHome extends Omit<ProjectTaskBoardView, 'space'> {
  readonly space: ProjectTaskSpaceWithOverview;
  readonly projectOverview: ProjectOverview;
  readonly panorama: ProjectPanorama;
}

export interface ProjectTaskSpaceSummaryWithGates extends ProjectTaskSpaceSummary {
  readonly pendingGatesCount: number;
}

export interface UpdateProjectBoardWithOverviewInput
  extends Omit<UpdateProjectBoardInput, 'conventions'> {
  readonly conventions?: Partial<ProjectConventionsWithAutonomy>;
  readonly projectOverview?: ProjectOverviewPatch;
}

export interface WorkstreamGateResult {
  readonly space: ProjectTaskSpaceWithOverview;
  readonly workstream: ProjectWorkstreamRecord;
}

export function isAutonomyMode(value: unknown): value is AutonomyMode {
  return typeof value === 'string' && (AUTONOMY_MODES as readonly string[]).includes(value);
}

export function isWorkstreamGateState(value: unknown): value is WorkstreamGateState {
  return (
    typeof value === 'string' && (WORKSTREAM_GATE_STATES as readonly string[]).includes(value)
  );
}

export function isWorkstreamGateAction(value: unknown): value is WorkstreamGateAction {
  return (
    typeof value === 'string' && (WORKSTREAM_GATE_ACTIONS as readonly string[]).includes(value)
  );
}

export function isProjectMilestoneStatus(value: unknown): value is ProjectMilestoneStatus {
  return (
    typeof value === 'string' &&
    (PROJECT_MILESTONE_STATUSES as readonly string[]).includes(value)
  );
}

export function hasNonDefaultConventions(
  conventions: ProjectConventions & { readonly autonomyMode?: AutonomyMode }
): boolean {
  return (
    hasBaseNonDefaultConventions(conventions) ||
    (conventions.autonomyMode !== undefined && conventions.autonomyMode !== DEFAULT_AUTONOMY_MODE)
  );
}

export function hasProjectOverviewContent(overview: ProjectOverview): boolean {
  return (
    overview.summary.trim() !== '' ||
    overview.milestones.length > 0 ||
    overview.notes.length > 0 ||
    overview.workstreams.length > 0
  );
}

export function resolveWorkstreamKey(
  branch: string | null,
  subtopic: string | null
): string | null {
  if (branch !== null && branch !== '') return `branch:${branch}`;
  if (subtopic !== null && subtopic !== '') return `subtopic:${subtopic}`;
  return null;
}

export function countPendingWorkstreamGates(
  workstreams: readonly ProjectWorkstreamRecord[] | undefined
): number {
  if (!workstreams || workstreams.length === 0) return 0;
  let count = 0;
  for (const ws of workstreams) {
    if (
      ws.archivedAt === null &&
      (ws.gateState === 'awaiting_plan_approval' || ws.gateState === 'awaiting_merge_approval')
    ) {
      count += 1;
    }
  }
  return count;
}

import { randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  DEFAULT_PROJECT_TEAM_ROSTER,
  hasAnyRosterMember,
  isProjectBranchPolicy,
  isProjectReviewPolicy,
  isTaskCategory,
  isTaskHandoffKind,
  isTaskNeedsMeReason,
  isTaskShareDeliveryMode,
  isTaskShareMode,
  isTaskShareTargetKind,
  isTaskStatus,
  isTaskVerificationStatus,
  TASK_SPACE_LIMITS,
  TaskSpaceError,
  type ConversationSharePreview,
  type CreateConversationShareInput,
  type CreateConversationShareResult,
  type CreateTaskInput,
  type HandoffTaskInput,
  type HandoffTaskResult,
  type ListTasksFilter,
  type ProjectConventions,
  type ProjectIdentity,
  type ProjectTaskSpace,
  type ProjectTeamRoster,
  type ReadSharedTurnsResult,
  type ResolvedProjectRoster,
  type ResolvedRosterSlot,
  type SearchSharedConversationResult,
  type TaskBridgeChatActivity,
  type TaskCategory,
  type TaskConversationTurn,
  type TaskDependencyState,
  type TaskDetailView,
  type TaskDispatchLifecycleEvent,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskItem,
  type TaskItemView,
  type TaskNeedsMeReason,
  type TaskResolvedRole,
  type TaskSelectedTurn,
  type TaskShare,
  type TaskShareDeliveryMode,
  type TaskSpaceCaller,
  type TaskSpaceStats,
  type TaskStatus,
  type TaskVerificationStatus,
  type UpdateTaskInput
} from './contracts.js';
import { redactSharedConversationSecrets } from './redact.js';
import type { TaskConversationRetriever } from './retriever.js';
import type { TaskSpaceStore } from './store.js';
import {
  DEFAULT_AUTONOMY_MODE,
  DEFAULT_PROJECT_AGENT_POOL,
  DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY,
  DEFAULT_PROJECT_OVERVIEW,
  DEMAND_LIMITS,
  hasNonDefaultAgentPool,
  hasNonDefaultConventions,
  hasProjectOverviewContent,
  isAgentPoolMode,
  isAgentRecruitingPolicy,
  isAutonomyMode,
  isDemandGateAction,
  isDemandNextStepOwner,
  isDemandStatus,
  isProjectMilestoneStatus,
  isProposedRolePreset,
  isWorkstreamGateAction,
  isWorkstreamGateState,
  PROJECT_OVERVIEW_LIMITS,
  resolveWorkstreamKey,
  type AgentPoolEphemeralRoleView,
  type AgentPoolMemberView,
  type AutonomyMode,
  type CreateDemandInput,
  type DemandCountsView,
  type DemandDetailView,
  type DemandGateInput,
  type DemandGateResult,
  type DemandNextStepOwner,
  type DemandParticipantSessionView,
  type DemandParticipantView,
  type DemandRecord,
  type DemandStatus,
  type DemandView,
  type GlobalEphemeralRoleItem,
  type ProjectAgentPool,
  type ProjectConventionsWithAutonomy,
  type ProjectMemoNote,
  type ProjectMilestone,
  type ProjectOverview,
  type ProjectOverviewPatch,
  type ProjectPanorama,
  type ProjectPanoramaBranch,
  type ProjectTaskBoardViewWithHome,
  type ProjectTaskSpaceSummaryWithGates,
  type ProjectTaskSpaceWithOverview,
  type ProjectWorkstreamRecord,
  type PromoteEphemeralRoleResult,
  type ProposedRoleSpec,
  type ProposedRoleSpecInput,
  type ResolvedAgentPoolView,
  type UpdateDemandInput,
  type UpdateProjectBoardWithOverviewInput,
  type WorkstreamGateInput,
  type WorkstreamGateResult,
  type WorkstreamGateState
} from './types.js';

export interface TaskSpaceMutationEvent {
  readonly projectKey?: string | null;
  readonly taskId?: string;
  readonly demandId?: string;
  readonly revision?: number;
}

export interface TaskSpaceCoordinatorOptions {
  readonly store: TaskSpaceStore;
  readonly retriever: TaskConversationRetriever;
  readonly bridge: TaskExecutionBridge;
  readonly now?: () => string;
  readonly onMutated?: (event: TaskSpaceMutationEvent) => void;
}

function assertCleanBoundedText(
  value: string,
  field: string,
  maxBytes: number,
  options: { readonly allowEmpty?: boolean; readonly maxChars?: number } = {}
): string {
  if (value.includes('\0')) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' cannot contain NUL characters.`);
  }
  const trimmed = value.trim();
  if (options.allowEmpty !== true && trimmed === '') {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a non-empty string.`);
  }
  if (options.maxChars !== undefined && Array.from(trimmed).length > options.maxChars) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' exceeds maximum length of ${options.maxChars} characters.`
    );
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' exceeds maximum size of ${maxBytes} bytes.`
    );
  }
  return value;
}

function truncateText(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const chars = Array.from(value);
  let out = '';
  let used = 0;
  for (const ch of chars) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size + 3 > maxBytes) break;
    out += ch;
    used += size;
  }
  return `${out}…`;
}

function defaultProjectSpace(
  projectKey: string,
  displayName: string,
  timestamp: string
): ProjectTaskSpaceWithOverview {
  return {
    projectKey,
    displayName,
    managerRoleId: null,
    managerChatId: null,
    blackboardMarkdown: '',
    conventions: DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY,
    roster: DEFAULT_PROJECT_TEAM_ROSTER,
    projectOverview: DEFAULT_PROJECT_OVERVIEW,
    agentPool: DEFAULT_PROJECT_AGENT_POOL,
    revision: 0,
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function validateRelativeRepoPath(raw: string, field: string, maxChars: number): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' entries cannot contain NUL or control characters.`
    );
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' entries cannot be empty.`);
  }
  if (Array.from(trimmed).length > maxChars) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' entry exceeds maximum length of ${maxChars} characters.`
    );
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.endsWith('/')
  ) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' entry '${trimmed}' must be a clean relative POSIX repository path.`
    );
  }
  const segments = trimmed.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' entry '${trimmed}' cannot contain '.', '..', or empty path segments.`
    );
  }
  return trimmed;
}

function validateCleanStringArray(
  raw: unknown,
  field: string,
  maxItems: number,
  normalizeItem: (item: string) => string
): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be an array of strings.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new TaskSpaceError(400, 'invalid_request', `'${field}' entries must be strings.`);
    }
    const clean = normalizeItem(entry);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  if (out.length > maxItems) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' exceeds maximum limit of ${maxItems} entries.`
    );
  }
  return out;
}

function validateConventionsPatch(
  existing: ProjectConventionsWithAutonomy,
  patch: Partial<ProjectConventionsWithAutonomy>
): ProjectConventionsWithAutonomy {
  let branchPolicy = existing.branchPolicy;
  if (patch.branchPolicy !== undefined) {
    if (!isProjectBranchPolicy(patch.branchPolicy)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid branchPolicy '${String(patch.branchPolicy)}'.`
      );
    }
    branchPolicy = patch.branchPolicy;
  }

  let reviewPolicy = existing.reviewPolicy;
  if (patch.reviewPolicy !== undefined) {
    if (!isProjectReviewPolicy(patch.reviewPolicy)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid reviewPolicy '${String(patch.reviewPolicy)}'.`
      );
    }
    reviewPolicy = patch.reviewPolicy;
  }

  let baseBranch = existing.baseBranch;
  if (patch.baseBranch !== undefined) {
    if (typeof patch.baseBranch !== 'string' || /[\x00-\x1f\x7f]/.test(patch.baseBranch)) {
      throw new TaskSpaceError(400, 'invalid_request', "'conventions.baseBranch' must be a clean string.");
    }
    const trimmed = patch.baseBranch.trim();
    if (Array.from(trimmed).length > TASK_SPACE_LIMITS.maxBaseBranchChars) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'conventions.baseBranch' exceeds maximum length of ${TASK_SPACE_LIMITS.maxBaseBranchChars} characters.`
      );
    }
    if (trimmed !== '' && (/[\s\\]/.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('..'))) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'conventions.baseBranch' value '${trimmed}' is not a valid Git branch name.`
      );
    }
    baseBranch = trimmed;
  }

  let branchPrefix = existing.branchPrefix;
  if (patch.branchPrefix !== undefined) {
    if (typeof patch.branchPrefix !== 'string' || /[\x00-\x1f\x7f]/.test(patch.branchPrefix)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'conventions.branchPrefix' must be a clean string."
      );
    }
    const trimmed = patch.branchPrefix.trim();
    if (Array.from(trimmed).length > TASK_SPACE_LIMITS.maxBranchPrefixChars) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'conventions.branchPrefix' exceeds maximum length of ${TASK_SPACE_LIMITS.maxBranchPrefixChars} characters.`
      );
    }
    if (
      trimmed !== '' &&
      (/[\s\\]/.test(trimmed) ||
        trimmed.startsWith('/') ||
        trimmed.startsWith('-') ||
        trimmed.includes('..'))
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'conventions.branchPrefix' value '${trimmed}' is not a valid Git branch prefix.`
      );
    }
    branchPrefix = trimmed;
  }

  const docPaths =
    patch.docPaths === undefined
      ? existing.docPaths
      : validateCleanStringArray(
          patch.docPaths,
          'conventions.docPaths',
          TASK_SPACE_LIMITS.maxDocPaths,
          (entry) =>
            validateRelativeRepoPath(entry, 'conventions.docPaths', TASK_SPACE_LIMITS.maxDocPathChars)
        );

  const protectedPaths =
    patch.protectedPaths === undefined
      ? existing.protectedPaths
      : validateCleanStringArray(
          patch.protectedPaths,
          'conventions.protectedPaths',
          TASK_SPACE_LIMITS.maxProtectedPaths,
          (entry) =>
            validateRelativeRepoPath(
              entry,
              'conventions.protectedPaths',
              TASK_SPACE_LIMITS.maxProtectedPathChars
            )
        );

  const verificationCommands =
    patch.verificationCommands === undefined
      ? existing.verificationCommands
      : validateCleanStringArray(
          patch.verificationCommands,
          'conventions.verificationCommands',
          TASK_SPACE_LIMITS.maxVerificationCommands,
          (entry) => {
            if (/[\0\r\n]/.test(entry)) {
              throw new TaskSpaceError(
                400,
                'invalid_request',
                "'conventions.verificationCommands' entries must be single-line commands."
              );
            }
            const trimmed = entry.trim();
            if (trimmed === '') {
              throw new TaskSpaceError(
                400,
                'invalid_request',
                "'conventions.verificationCommands' entries cannot be empty."
              );
            }
            if (Array.from(trimmed).length > TASK_SPACE_LIMITS.maxVerificationCommandChars) {
              throw new TaskSpaceError(
                400,
                'invalid_request',
                `'conventions.verificationCommands' entry exceeds ${TASK_SPACE_LIMITS.maxVerificationCommandChars} characters.`
              );
            }
            return trimmed;
          }
        );

  let autonomyMode = existing.autonomyMode;
  if (patch.autonomyMode !== undefined) {
    if (!isAutonomyMode(patch.autonomyMode)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid autonomyMode '${String(patch.autonomyMode)}'.`
      );
    }
    autonomyMode = patch.autonomyMode;
  }

  return {
    branchPolicy,
    baseBranch,
    branchPrefix,
    docPaths,
    protectedPaths,
    verificationCommands,
    reviewPolicy,
    autonomyMode
  };
}

function normalizeOptionalSubtopic(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (/[\0\r\n]/.test(raw)) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      "'subtopic' cannot contain NUL or newline characters."
    );
  }
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (Array.from(trimmed).length > TASK_SPACE_LIMITS.maxSubtopicChars) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'subtopic' exceeds maximum length of ${TASK_SPACE_LIMITS.maxSubtopicChars} characters.`
    );
  }
  return trimmed;
}

function normalizeOptionalCommitSha(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      "'commitSha' must be a clean revision or commit SHA without whitespace."
    );
  }
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (
    trimmed.length > TASK_SPACE_LIMITS.maxCommitShaChars ||
    trimmed.startsWith('-') ||
    trimmed.includes('..')
  ) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'commitSha' '${trimmed}' is invalid (max ${TASK_SPACE_LIMITS.maxCommitShaChars} chars).`
    );
  }
  return trimmed;
}

function deriveSafeWorktreeSlug(seed: string, taskId: string): string {
  const cleanSeed = seed
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 44)
    .replace(/[.-]+$/g, '');
  const suffix = taskId.replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase() || 'task';
  const base = cleanSeed || 'task';
  const candidate = `${base}-${suffix}`;
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(candidate) ? candidate : `task-${suffix}`;
}

export function formatProjectConventionsBlock(
  conventions: ProjectConventions & { readonly autonomyMode?: AutonomyMode },
  options?: {
    readonly isolatedWorkstreams?: readonly ProjectWorkstreamRecord[];
    readonly currentBranch?: string | null;
    readonly includeDefaultAutonomy?: boolean;
  }
): string | null {
  const isolatedWorkstreams = options?.isolatedWorkstreams ?? [];
  if (
    options?.includeDefaultAutonomy !== true &&
    !hasNonDefaultConventions(conventions) &&
    isolatedWorkstreams.length === 0
  ) {
    return null;
  }
  const lines: string[] = [];
  if (conventions.branchPolicy === 'isolated_no_merge') {
    lines.push(
      `- Branch Isolation Policy: STRICT ISOLATION (isolated_no_merge) — Work ONLY in your assigned feature branch / worktree${conventions.baseBranch ? ` (branched from ${conventions.baseBranch})` : ''}. NEVER checkout, commit to, or merge back into 'main' or the primary root checkout.`
    );
  } else if (conventions.branchPolicy === 'verify_then_merge') {
    lines.push(
      `- Branch Policy: verify_then_merge${conventions.baseBranch ? ` (base branch: ${conventions.baseBranch})` : ''} — Verify all required gates before merging back.`
    );
  } else {
    lines.push(
      `- Branch Policy: direct_branch${conventions.baseBranch ? ` (base branch: ${conventions.baseBranch})` : ''}`
    );
  }

  const autonomyMode = conventions.autonomyMode ?? DEFAULT_AUTONOMY_MODE;
  if (autonomyMode === 'full_local_auto') {
    lines.push(
      '- Autonomy Mode: full_local_auto — After all required gates and reviews pass, you may merge into the local base branch and archive/release clean managed worktrees. NEVER `git push` to remote unless explicitly requested; pause only on major scope/architecture blockers.'
    );
  } else if (autonomyMode === 'auto_until_merge_gate') {
    lines.push(
      '- Autonomy Mode: auto_until_merge_gate — Post a brief plan and proceed autonomously through execution, reviews, and repairs without interrupting the user, then stop at `request_merge` (`awaiting_merge_approval`) and wait for human approval before merging or archiving.'
    );
  } else {
    lines.push(
      '- Autonomy Mode: plan_then_merge_gate — Submit a brief plan via `request_plan` (`awaiting_plan_approval`) and wait for human approval; once approved, execute, review, and repair autonomously until stopping at `request_merge` (`awaiting_merge_approval`) for human approval before merging or archiving.'
    );
  }
  lines.push(
    '- Subtopic & Peer Session Rule: 1 Subtopic = 1 Git Branch — Keep all subtasks, reviews, and repairs for a subtopic on one shared feature branch/worktree. All agent sessions on that branch are equal peers keyed by (project, branch, role, chatId); reuse existing peer sessions idempotently for follow-ups/rework and pass `--fresh` only for independent read-only review rounds.'
  );
  if (isolatedWorkstreams.length > 0) {
    const labels = isolatedWorkstreams.map((w) => w.branch ?? w.subtopic ?? w.key);
    const currentIsolated =
      options?.currentBranch != null &&
      isolatedWorkstreams.some((w) => w.branch === options.currentBranch);
    lines.push(
      `- Isolated Experiment Branches (isolatedExperiment — NEVER auto-merge or auto-archive): ${labels.join(', ')}${currentIsolated ? ` [CURRENT BRANCH '${options.currentBranch}' IS ISOLATED — keep all changes strictly on this branch]` : ''}`
    );
  }

  if (conventions.branchPrefix.trim() !== '') {
    lines.push(`- Branch Prefix: ${conventions.branchPrefix.trim()}`);
  }
  if (conventions.docPaths.length > 0) {
    lines.push(`- Required Repo Docs: ${conventions.docPaths.join(', ')}`);
  }
  if (conventions.protectedPaths.length > 0) {
    lines.push(
      `- Protected Zero-Diff Paths (MUST remain 0 diff): ${conventions.protectedPaths.join(', ')}`
    );
  }
  if (conventions.verificationCommands.length > 0) {
    lines.push('- Verification Gates:');
    for (const cmd of conventions.verificationCommands) {
      lines.push(`  - \`${cmd}\``);
    }
  }
  if (conventions.reviewPolicy !== 'none') {
    const label =
      conventions.reviewPolicy === 'code_and_ux_review'
        ? 'code_and_ux_review (CodeReviewer + UxReviewer required)'
        : 'code_review (CodeReviewer required)';
    lines.push(`- Review Policy: ${label}`);
  }
  return lines.join('\n');
}

function buildDeterministicSummary(title: string, turns: readonly TaskConversationTurn[]): string {
  if (turns.length === 0) {
    return `### ${title}\n\n（暂无已完结问答回合）`;
  }
  const recent = turns.slice(-5);
  const lines: string[] = [`### ${title}（共 ${turns.length} 轮对话摘要）`, ''];
  for (const turn of recent) {
    const userSnippet = truncateText(turn.userText.replace(/\s+/g, ' ').trim(), 140);
    const assistantSnippet = truncateText(turn.assistantText.replace(/\s+/g, ' ').trim(), 220);
    lines.push(`- **第 ${turn.turnIndex} 轮**`);
    if (userSnippet !== '') lines.push(`  - 问：${userSnippet}`);
    if (assistantSnippet !== '') lines.push(`  - 答：${assistantSnippet}`);
  }
  return lines.join('\n');
}

function normalizeOverviewItemId(
  raw: string | undefined,
  prefix: 'ms' | 'nt',
  field: string,
  seen: Set<string>
): string {
  let id: string;
  if (raw === undefined) {
    do {
      id = `${prefix}_${randomBytes(6).toString('hex')}`;
    } while (seen.has(id));
  } else {
    if (/[\x00-\x1f\x7f]/.test(raw)) {
      throw new TaskSpaceError(400, 'invalid_request', `'${field}' cannot contain control characters.`);
    }
    const trimmed = raw.trim();
    if (trimmed === '') {
      throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a non-empty string.`);
    }
    if (Array.from(trimmed).length > PROJECT_OVERVIEW_LIMITS.maxItemIdChars) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'${field}' exceeds maximum length of ${PROJECT_OVERVIEW_LIMITS.maxItemIdChars} characters.`
      );
    }
    if (seen.has(trimmed)) {
      throw new TaskSpaceError(400, 'invalid_request', `Duplicate ${field} '${trimmed}'.`);
    }
    id = trimmed;
  }
  seen.add(id);
  return id;
}

function normalizeOverviewTimestamp(raw: string | undefined, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' cannot contain control characters.`);
  }
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed.length > PROJECT_OVERVIEW_LIMITS.maxTimestampChars ||
    !Number.isFinite(Date.parse(trimmed))
  ) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a valid ISO timestamp.`);
  }
  return trimmed;
}

function normalizeOptionalOverviewBranch(raw: string | null | undefined, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be a clean string.`);
  }
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (Array.from(trimmed).length > TASK_SPACE_LIMITS.maxBaseBranchChars) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' exceeds maximum length of ${TASK_SPACE_LIMITS.maxBaseBranchChars} characters.`
    );
  }
  if (/[\s\\]/.test(trimmed) || trimmed.startsWith('-') || trimmed.includes('..')) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' value '${trimmed}' is not a valid Git branch name.`
    );
  }
  return trimmed;
}

function validateProjectOverviewPatch(
  existing: ProjectOverview,
  patch: ProjectOverviewPatch,
  nowIso: string
): ProjectOverview {
  const summary =
    patch.summary === undefined
      ? existing.summary
      : assertCleanBoundedText(
          patch.summary,
          'projectOverview.summary',
          PROJECT_OVERVIEW_LIMITS.maxSummaryBytes,
          { allowEmpty: true }
        );

  let milestones = existing.milestones;
  if (patch.milestones !== undefined) {
    if (!Array.isArray(patch.milestones)) {
      throw new TaskSpaceError(400, 'invalid_request', "'projectOverview.milestones' must be an array.");
    }
    if (patch.milestones.length > PROJECT_OVERVIEW_LIMITS.maxMilestones) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'projectOverview.milestones' exceeds maximum limit of ${PROJECT_OVERVIEW_LIMITS.maxMilestones} entries.`
      );
    }
    const existingById = new Map(existing.milestones.map((m) => [m.id, m]));
    const seen = new Set<string>();
    const next: ProjectMilestone[] = [];
    for (const entry of patch.milestones) {
      const id = normalizeOverviewItemId(entry.id, 'ms', 'projectOverview.milestones[].id', seen);
      if (/[\r\n]/.test(entry.title)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "'projectOverview.milestones[].title' must be a single line."
        );
      }
      const title = assertCleanBoundedText(
        entry.title,
        'projectOverview.milestones[].title',
        PROJECT_OVERVIEW_LIMITS.maxMilestoneTitleChars * 4,
        { maxChars: PROJECT_OVERVIEW_LIMITS.maxMilestoneTitleChars }
      ).trim();
      if (!isProjectMilestoneStatus(entry.status)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid milestone status '${String(entry.status)}'.`
        );
      }
      const branch = normalizeOptionalOverviewBranch(
        entry.branch,
        'projectOverview.milestones[].branch'
      );
      const commitSha = normalizeOptionalCommitSha(entry.commitSha) ?? undefined;
      const rawSummary =
        entry.summary === undefined || entry.summary === null
          ? undefined
          : assertCleanBoundedText(
              entry.summary,
              'projectOverview.milestones[].summary',
              PROJECT_OVERVIEW_LIMITS.maxMilestoneSummaryBytes,
              { allowEmpty: true }
            ).trim() || undefined;
      const explicitUpdatedAt = normalizeOverviewTimestamp(
        entry.updatedAt,
        'projectOverview.milestones[].updatedAt'
      );
      const prev = existingById.get(id);
      const unchanged =
        prev !== undefined &&
        prev.title === title &&
        prev.status === entry.status &&
        prev.branch === branch &&
        prev.commitSha === commitSha &&
        prev.summary === rawSummary;
      const updatedAt = explicitUpdatedAt ?? (unchanged ? prev.updatedAt : nowIso);
      next.push({
        id,
        title,
        status: entry.status,
        ...(branch === undefined ? {} : { branch }),
        ...(commitSha === undefined ? {} : { commitSha }),
        ...(rawSummary === undefined ? {} : { summary: rawSummary }),
        updatedAt
      });
    }
    milestones = next;
  }

  let notes = existing.notes;
  if (patch.notes !== undefined) {
    if (!Array.isArray(patch.notes)) {
      throw new TaskSpaceError(400, 'invalid_request', "'projectOverview.notes' must be an array.");
    }
    if (patch.notes.length > PROJECT_OVERVIEW_LIMITS.maxNotes) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'projectOverview.notes' exceeds maximum limit of ${PROJECT_OVERVIEW_LIMITS.maxNotes} entries.`
      );
    }
    const existingById = new Map(existing.notes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const next: ProjectMemoNote[] = [];
    for (const entry of patch.notes) {
      const id = normalizeOverviewItemId(entry.id, 'nt', 'projectOverview.notes[].id', seen);
      const text = assertCleanBoundedText(
        entry.text,
        'projectOverview.notes[].text',
        PROJECT_OVERVIEW_LIMITS.maxNoteTextBytes,
        { maxChars: PROJECT_OVERVIEW_LIMITS.maxNoteTextChars }
      ).trim();
      const resolved = entry.resolved ?? false;
      const explicitCreatedAt = normalizeOverviewTimestamp(
        entry.createdAt,
        'projectOverview.notes[].createdAt'
      );
      const prev = existingById.get(id);
      next.push({
        id,
        text,
        resolved,
        createdAt: explicitCreatedAt ?? prev?.createdAt ?? nowIso
      });
    }
    notes = next;
  }

  let workstreams = existing.workstreams;
  if (patch.workstreams !== undefined) {
    if (!Array.isArray(patch.workstreams)) {
      throw new TaskSpaceError(400, 'invalid_request', "'projectOverview.workstreams' must be an array.");
    }
    if (patch.workstreams.length > PROJECT_OVERVIEW_LIMITS.maxWorkstreams) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'projectOverview.workstreams' exceeds maximum limit of ${PROJECT_OVERVIEW_LIMITS.maxWorkstreams} entries.`
      );
    }
    const existingByKey = new Map(existing.workstreams.map((w) => [w.key, w]));
    const seen = new Set<string>();
    const next: ProjectWorkstreamRecord[] = [];
    for (const entry of patch.workstreams) {
      const branch =
        normalizeOptionalOverviewBranch(entry.branch, 'projectOverview.workstreams[].branch') ??
        null;
      const subtopic = normalizeOptionalSubtopic(entry.subtopic) ?? null;
      let key: string;
      if (entry.key !== undefined) {
        if (/[\x00-\x1f\x7f]/.test(entry.key)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.workstreams[].key' cannot contain control characters."
          );
        }
        const trimmedKey = entry.key.trim();
        if (trimmedKey === '') {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.workstreams[].key' must be a non-empty string."
          );
        }
        if (Array.from(trimmedKey).length > PROJECT_OVERVIEW_LIMITS.maxWorkstreamKeyChars) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `'projectOverview.workstreams[].key' exceeds maximum length of ${PROJECT_OVERVIEW_LIMITS.maxWorkstreamKeyChars} characters.`
          );
        }
        key = trimmedKey;
      } else {
        const derived = resolveWorkstreamKey(branch, subtopic);
        if (derived === null) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.workstreams[]' requires 'branch', 'subtopic', or 'key'."
          );
        }
        key = derived;
      }
      if (seen.has(key)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Duplicate projectOverview.workstreams[].key '${key}'.`
        );
      }
      seen.add(key);

      const prev = existingByKey.get(key);
      let title: string;
      if (entry.title !== undefined) {
        if (/[\r\n]/.test(entry.title)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'projectOverview.workstreams[].title' must be a single line."
          );
        }
        title = assertCleanBoundedText(
          entry.title,
          'projectOverview.workstreams[].title',
          PROJECT_OVERVIEW_LIMITS.maxWorkstreamTitleChars * 4,
          { maxChars: PROJECT_OVERVIEW_LIMITS.maxWorkstreamTitleChars }
        ).trim();
      } else {
        title = prev?.title ?? subtopic ?? branch ?? key;
      }

      const gateState = entry.gateState ?? prev?.gateState ?? 'active';
      if (!isWorkstreamGateState(gateState)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid workstream gateState '${String(gateState)}'.`
        );
      }
      const isolatedExperiment = entry.isolatedExperiment ?? prev?.isolatedExperiment ?? false;
      const planSummary =
        entry.planSummary === undefined
          ? (prev?.planSummary ?? '')
          : assertCleanBoundedText(
              entry.planSummary,
              'projectOverview.workstreams[].planSummary',
              PROJECT_OVERVIEW_LIMITS.maxWorkstreamSummaryBytes,
              { allowEmpty: true }
            );
      const mergeSummary =
        entry.mergeSummary === undefined
          ? (prev?.mergeSummary ?? '')
          : assertCleanBoundedText(
              entry.mergeSummary,
              'projectOverview.workstreams[].mergeSummary',
              PROJECT_OVERVIEW_LIMITS.maxWorkstreamSummaryBytes,
              { allowEmpty: true }
            );
      const explicitArchivedAt =
        entry.archivedAt === undefined || entry.archivedAt === null
          ? undefined
          : normalizeOverviewTimestamp(entry.archivedAt, 'projectOverview.workstreams[].archivedAt');
      const archivedAt =
        gateState === 'merged_archived' ? (explicitArchivedAt ?? prev?.archivedAt ?? nowIso) : null;
      const explicitUpdatedAt = normalizeOverviewTimestamp(
        entry.updatedAt,
        'projectOverview.workstreams[].updatedAt'
      );
      const unchanged =
        prev !== undefined &&
        prev.branch === branch &&
        prev.subtopic === subtopic &&
        prev.title === title &&
        prev.gateState === gateState &&
        prev.isolatedExperiment === isolatedExperiment &&
        prev.planSummary === planSummary &&
        prev.mergeSummary === mergeSummary &&
        prev.archivedAt === archivedAt;
      next.push({
        key,
        branch,
        subtopic,
        title,
        gateState,
        isolatedExperiment,
        planSummary,
        mergeSummary,
        updatedAt: explicitUpdatedAt ?? (unchanged ? prev.updatedAt : nowIso),
        archivedAt
      });
    }
    workstreams = next;
  }

  return { summary, milestones, notes, workstreams };
}

function isPendingApprovalGate(state: WorkstreamGateState): boolean {
  return state === 'awaiting_plan_approval' || state === 'awaiting_merge_approval';
}

function assertAgentWorkstreamPatchAllowed(
  existing: readonly ProjectWorkstreamRecord[],
  next: readonly ProjectWorkstreamRecord[],
  autonomyMode: AutonomyMode
): void {
  const existingByKey = new Map(existing.map((w) => [w.key, w]));
  const nextByKey = new Map(next.map((w) => [w.key, w]));

  for (const prev of existing) {
    const after = nextByKey.get(prev.key);
    if (after === undefined) {
      if (prev.isolatedExperiment) {
        throw new TaskSpaceError(
          403,
          'branch_isolated_experiment',
          '该子话题分支标记为仅实验隔离，禁止自动合入归档或移除保护。'
        );
      }
      if (isPendingApprovalGate(prev.gateState)) {
        throw new TaskSpaceError(
          403,
          'human_approval_required',
          'Pending human approval gates cannot be removed by an agent session.'
        );
      }
      continue;
    }
    if (prev.isolatedExperiment && !after.isolatedExperiment) {
      throw new TaskSpaceError(
        403,
        'branch_isolated_experiment',
        'Only the local owner may lift isolatedExperiment protection on a branch.'
      );
    }
    if (isPendingApprovalGate(prev.gateState) && after.gateState !== prev.gateState) {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        `Pending human approval gate '${prev.gateState}' requires human (local_owner) confirmation.`
      );
    }
  }

  for (const after of next) {
    const prev = existingByKey.get(after.key);
    if (after.gateState === 'merged_archived' && prev?.gateState !== 'merged_archived') {
      if (prev?.isolatedExperiment === true || after.isolatedExperiment) {
        throw new TaskSpaceError(
          403,
          'branch_isolated_experiment',
          '该子话题分支标记为仅实验隔离，禁止自动合入归档。'
        );
      }
      if (autonomyMode !== 'full_local_auto') {
        throw new TaskSpaceError(
          403,
          'merge_approval_required',
          '当前放权模式要求合入前人工确认，请先调用 request_merge 等待批准。'
        );
      }
    }
  }
}

function appendWorkstreamNote(existing: string, prefix: string, note: string): string {
  const clean = note.trim();
  if (clean === '') return existing;
  const line = `[${prefix}] ${clean}`;
  const combined = existing.trim() === '' ? line : `${existing.replace(/\s+$/, '')}\n${line}`;
  return truncateUtf8Bytes(combined, PROJECT_OVERVIEW_LIMITS.maxWorkstreamSummaryBytes);
}

function computeStats(views: readonly TaskItemView[], pendingGatesCount = 0): TaskSpaceStats {
  let backlog = 0;
  let inProgress = 0;
  let needsMe = 0;
  let done = 0;
  for (const item of views) {
    if (item.effectiveStatus === 'backlog') backlog += 1;
    else if (item.effectiveStatus === 'in_progress') inProgress += 1;
    else if (item.effectiveStatus === 'needs_me') needsMe += 1;
    else if (item.effectiveStatus === 'done') done += 1;
  }
  return {
    total: views.length,
    backlog,
    inProgress,
    needsMe: needsMe + pendingGatesCount,
    done
  };
}

function computeProjectPanorama(
  space: ProjectTaskSpaceWithOverview,
  currentBranch: string | null,
  tasks: readonly TaskItemView[]
): ProjectPanorama {
  const baseBranch = space.conventions.baseBranch.trim() || 'main';
  let completedTasks = 0;
  let verifiedTasks = 0;
  let failedTasks = 0;
  let awaitingSignoffTasks = 0;

  interface BranchBucket {
    readonly key: string;
    branch: string | null;
    subtopic: string | null;
    readonly isBase: boolean;
    readonly isCurrent: boolean;
    readonly worktreePaths: Set<string>;
    latestCommitSha: string | null;
    latestCommitAt: string;
    latestUpdatedAt: string;
    readonly taskIds: string[];
    readonly chatIds: Set<string>;
    taskCount: number;
    doneCount: number;
    verifiedCount: number;
    failedCount: number;
    needsMeCount: number;
    runningCount: number;
  }

  const buckets = new Map<string, BranchBucket>();
  const ensureBucket = (
    key: string,
    branch: string | null,
    subtopic: string | null
  ): BranchBucket => {
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = {
        key,
        branch,
        subtopic,
        isBase: branch !== null && branch === baseBranch,
        isCurrent: branch !== null && currentBranch !== null && branch === currentBranch,
        worktreePaths: new Set<string>(),
        latestCommitSha: null,
        latestCommitAt: '',
        latestUpdatedAt: '',
        taskIds: [],
        chatIds: new Set<string>(),
        taskCount: 0,
        doneCount: 0,
        verifiedCount: 0,
        failedCount: 0,
        needsMeCount: 0,
        runningCount: 0
      };
      buckets.set(key, bucket);
    } else if (bucket.subtopic === null && subtopic !== null) {
      bucket.subtopic = subtopic;
    }
    return bucket;
  };

  if (currentBranch !== null) {
    ensureBucket(`branch:${currentBranch}`, currentBranch, null);
  }

  for (const task of tasks) {
    if (task.effectiveStatus === 'done') completedTasks += 1;
    if (task.verificationStatus === 'passed') verifiedTasks += 1;
    else if (task.verificationStatus === 'failed') failedTasks += 1;
    if (
      task.effectiveStatus === 'needs_me' &&
      task.verificationStatus === 'passed' &&
      task.effectiveNeedsMeReason === 'review'
    ) {
      awaitingSignoffTasks += 1;
    }

    const branch = task.branch?.trim() || null;
    const subtopic = task.subtopic?.trim() || null;
    let key: string | null = null;
    if (branch !== null) key = `branch:${branch}`;
    else if (subtopic !== null) key = `subtopic:${subtopic}`;
    else if (task.worktreePath !== null) key = `worktree:${path.basename(task.worktreePath)}`;
    if (key === null) continue;

    const bucket = ensureBucket(key, branch, subtopic);
    bucket.taskIds.push(task.taskId);
    bucket.taskCount += 1;
    if (task.effectiveStatus === 'done') bucket.doneCount += 1;
    if (task.verificationStatus === 'passed') bucket.verifiedCount += 1;
    else if (task.verificationStatus === 'failed') bucket.failedCount += 1;
    if (task.effectiveStatus === 'needs_me') bucket.needsMeCount += 1;
    if (
      !task.sessionDetached &&
      (task.pulse?.runState === 'running' || task.pulse?.runState === 'queued')
    ) {
      bucket.runningCount += 1;
    }
    if (task.activeChatId !== null && !task.sessionDetached) {
      bucket.chatIds.add(task.activeChatId);
    }
    if (task.worktreePath !== null) {
      bucket.worktreePaths.add(task.worktreePath);
    }
    if (task.updatedAt > bucket.latestUpdatedAt) {
      bucket.latestUpdatedAt = task.updatedAt;
    }
    if (task.commitSha !== null && task.updatedAt >= bucket.latestCommitAt) {
      bucket.latestCommitSha = task.commitSha;
      bucket.latestCommitAt = task.updatedAt;
    }
  }

  const branches: ProjectPanoramaBranch[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.isBase !== b.isBase) return a.isBase ? -1 : 1;
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      if ((a.runningCount > 0) !== (b.runningCount > 0)) return a.runningCount > 0 ? -1 : 1;
      if ((a.needsMeCount > 0) !== (b.needsMeCount > 0)) return a.needsMeCount > 0 ? -1 : 1;
      if (a.latestUpdatedAt !== b.latestUpdatedAt) {
        return b.latestUpdatedAt.localeCompare(a.latestUpdatedAt);
      }
      return a.key.localeCompare(b.key);
    })
    .map((b) => ({
      key: b.key,
      branch: b.branch,
      subtopic: b.subtopic,
      isBase: b.isBase,
      isCurrent: b.isCurrent,
      worktreePaths: [...b.worktreePaths],
      latestCommitSha: b.latestCommitSha,
      latestUpdatedAt: b.latestUpdatedAt,
      taskIds: b.taskIds,
      chatIds: [...b.chatIds],
      taskCount: b.taskCount,
      doneCount: b.doneCount,
      verifiedCount: b.verifiedCount,
      failedCount: b.failedCount,
      needsMeCount: b.needsMeCount,
      runningCount: b.runningCount
    }));

  const milestones = space.projectOverview.milestones;
  const notes = space.projectOverview.notes;
  let milestonesCompleted = 0;
  let milestonesLocked = 0;
  for (const m of milestones) {
    if (m.status === 'locked_pass') {
      milestonesCompleted += 1;
      milestonesLocked += 1;
    } else if (m.status === 'verified') {
      milestonesCompleted += 1;
    }
  }
  let openNotes = 0;
  let resolvedNotes = 0;
  for (const n of notes) {
    if (n.resolved) resolvedNotes += 1;
    else openNotes += 1;
  }

  const totalTasks = tasks.length;
  return {
    baseBranch,
    progress: {
      totalTasks,
      completedTasks,
      verifiedTasks,
      failedTasks,
      awaitingSignoffTasks,
      completionRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
      verificationRate: totalTasks > 0 ? Math.round((verifiedTasks / totalTasks) * 100) : 0,
      milestonesTotal: milestones.length,
      milestonesCompleted,
      milestonesLocked,
      openNotes,
      resolvedNotes
    },
    branches
  };
}

const ALLOWED_PERMISSION_MODES = new Set([
  'full-access',
  'auto',
  'accept-edits',
  'plan',
  'inherit'
]);

const CREATE_DEMAND_STATUSES = new Set<DemandStatus>(['inbox', 'active', 'awaiting_plan']);

function isPendingDemandGate(status: DemandStatus): boolean {
  return status === 'awaiting_plan' || status === 'awaiting_merge';
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== new Set(b).size) return false;
  return b.every((item) => setA.has(item));
}

function validateDemandBranches(raw: readonly string[], field: string): readonly string[] {
  return validateCleanStringArray(raw, field, DEMAND_LIMITS.maxBranches, (entry) => {
    const normalized = normalizeOptionalOverviewBranch(entry, field);
    if (normalized === undefined) {
      throw new TaskSpaceError(400, 'invalid_request', `'${field}' entries cannot be empty.`);
    }
    return normalized;
  });
}

function validateDemandAllowPaths(raw: readonly string[], field: string): readonly string[] {
  return validateCleanStringArray(raw, field, DEMAND_LIMITS.maxAllowPaths, (entry) =>
    validateRelativeRepoPath(entry, field, DEMAND_LIMITS.maxAllowPathChars)
  );
}

function validateProposedRoles(
  raw: readonly ProposedRoleSpecInput[],
  field: string
): readonly ProposedRoleSpec[] {
  if (!Array.isArray(raw)) {
    throw new TaskSpaceError(400, 'invalid_request', `'${field}' must be an array.`);
  }
  if (raw.length > DEMAND_LIMITS.maxProposedRoles) {
    throw new TaskSpaceError(
      400,
      'invalid_request',
      `'${field}' exceeds maximum limit of ${DEMAND_LIMITS.maxProposedRoles} entries.`
    );
  }
  const seen = new Set<string>();
  const out: ProposedRoleSpec[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]!;
    const prefix = `${field}[${i}]`;
    let draftId: string;
    if (item.draftId === undefined || item.draftId.trim() === '') {
      do {
        draftId = `drf_${randomBytes(6).toString('hex')}`;
      } while (seen.has(draftId));
    } else {
      if (/[\x00-\x1f\x7f]/.test(item.draftId)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `'${prefix}.draftId' cannot contain control characters.`
        );
      }
      draftId = item.draftId.trim();
      if (Array.from(draftId).length > DEMAND_LIMITS.maxDraftIdChars) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `'${prefix}.draftId' exceeds maximum length of ${DEMAND_LIMITS.maxDraftIdChars} characters.`
        );
      }
      if (seen.has(draftId)) {
        throw new TaskSpaceError(400, 'invalid_request', `Duplicate proposed role draftId '${draftId}'.`);
      }
    }
    seen.add(draftId);

    if (/[\r\n]/.test(item.name)) {
      throw new TaskSpaceError(400, 'invalid_request', `'${prefix}.name' must be a single line.`);
    }
    const name = assertCleanBoundedText(
      item.name,
      `${prefix}.name`,
      DEMAND_LIMITS.maxRoleNameChars * 4,
      { maxChars: DEMAND_LIMITS.maxRoleNameChars }
    ).trim();

    if (item.preset !== undefined && !isProposedRolePreset(item.preset)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid preset '${String(item.preset)}' in '${prefix}.preset'.`
      );
    }
    if (
      item.permissionMode !== undefined &&
      !ALLOWED_PERMISSION_MODES.has(item.permissionMode)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid permissionMode '${String(item.permissionMode)}' in '${prefix}.permissionMode'.`
      );
    }

    const cleanOptional = (
      val: string | undefined,
      sub: string,
      maxBytes: number,
      singleLine: boolean
    ): string | undefined => {
      if (val === undefined) return undefined;
      if (singleLine && /[\x00-\x1f\x7f]/.test(val)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `'${prefix}.${sub}' cannot contain control characters.`
        );
      }
      const checked = assertCleanBoundedText(val, `${prefix}.${sub}`, maxBytes, { allowEmpty: true });
      return singleLine ? checked.trim() || undefined : checked;
    };

    const runtimeKind = cleanOptional(item.runtimeKind, 'runtimeKind', 120, true);
    const model = cleanOptional(item.model, 'model', 200, true);
    if (model !== undefined) {
      const slash = model.indexOf('/');
      if (slash <= 0 || slash === model.length - 1) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `'${prefix}.model' must be '<providerId>/<modelId>'.`
        );
      }
    }
    const thinking = cleanOptional(item.thinking, 'thinking', 120, true);
    const avatar = cleanOptional(item.avatar, 'avatar', 120, true);
    const description = cleanOptional(item.description, 'description', DEMAND_LIMITS.maxRoleFieldBytes, false);
    const instructions = cleanOptional(item.instructions, 'instructions', DEMAND_LIMITS.maxRoleFieldBytes, false);

    out.push({
      draftId,
      name,
      ...(item.preset === undefined ? {} : { preset: item.preset }),
      ...(runtimeKind === undefined ? {} : { runtimeKind }),
      ...(model === undefined ? {} : { model }),
      ...(thinking === undefined ? {} : { thinking }),
      ...(item.permissionMode === undefined ? {} : { permissionMode: item.permissionMode }),
      ...(avatar === undefined ? {} : { avatar }),
      ...(description === undefined ? {} : { description }),
      ...(instructions === undefined ? {} : { instructions })
    });
  }
  return out;
}

function countCombinedPendingGates(
  workstreams: readonly ProjectWorkstreamRecord[] | undefined,
  demands: readonly DemandRecord[]
): number {
  const migratedKeys = new Set<string>();
  let count = 0;
  for (const d of demands) {
    if (d.legacyMigratedKey !== null) migratedKeys.add(d.legacyMigratedKey);
    if (isPendingDemandGate(d.status)) count += 1;
  }
  if (workstreams !== undefined) {
    for (const ws of workstreams) {
      if (migratedKeys.has(ws.key)) continue;
      if (
        ws.archivedAt === null &&
        (ws.gateState === 'awaiting_plan_approval' || ws.gateState === 'awaiting_merge_approval')
      ) {
        count += 1;
      }
    }
  }
  return count;
}

function runStatePriority(state: DemandParticipantSessionView['runState']): number {
  switch (state) {
    case 'waiting_answer':
      return 4;
    case 'running':
      return 3;
    case 'queued':
      return 2;
    case 'paused_error':
      return 1;
    case 'idle':
      return 0;
  }
}

function participantStatePriority(state: DemandParticipantView['activeState']): number {
  switch (state) {
    case 'waiting_answer':
      return 0;
    case 'running':
      return 1;
    case 'idle':
      return 2;
    case 'completed':
      return 3;
    case 'archived':
      return 4;
  }
}

function isBaseLikeBranch(branch: string, configuredBaseBranch: string): boolean {
  const base = configuredBaseBranch.trim() || 'main';
  return branch === 'main' || branch === 'master' || branch === base;
}

function buildNewDemandManagerPrompt(
  demand: DemandRecord,
  space: ProjectTaskSpaceWithOverview
): string {
  const lines: string[] = [
    `[NEW DEMAND · ${demand.demandId}] ${demand.title}`,
    `- Project: ${space.displayName} (${space.projectKey})`,
    `- Demand ID: ${demand.demandId}`,
    `- Status: ${demand.status}`,
    ...(demand.branches.length > 0 ? [`- Branches: ${demand.branches.join(', ')}`] : []),
    ...(demand.allowPaths.length > 0 ? [`- Allowed Paths: ${demand.allowPaths.join(', ')}`] : []),
    ...(demand.isolatedExperiment ? ['- Isolated Experiment: true (do not auto-merge or auto-archive)'] : []),
    ...(demand.nextStepText.trim() !== '' ? [`- Next Step: ${demand.nextStepText.trim()}`] : []),
    ''
  ];
  if (demand.briefMarkdown.trim() !== '') {
    lines.push('## Demand Brief', truncateText(demand.briefMarkdown.trim(), 4000), '');
  }
  lines.push(
    `Keep all plans, notes, and subtasks strictly scoped to \`--demand ${demand.demandId}\` (e.g. \`sidera task blackboard --demand ${demand.demandId} --set "..." --json\`, \`sidera task create --demand ${demand.demandId} --title "..." --json\`, \`sidera dispatch start --demand ${demand.demandId} ...\`). Do NOT write single-demand rules into project-level blackboard or global conventions.`
  );
  return lines.join('\n').trim();
}

function buildHandoffPromptCapsule(input: {
  readonly task: TaskItem;
  readonly space: ProjectTaskSpace | ProjectTaskSpaceWithOverview;
  readonly demand?: DemandRecord;
  readonly kind: string;
  readonly fromActor: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly subtopic?: string | null;
  readonly note: string;
  readonly share?: TaskShare;
}): string {
  const effectiveSubtopic = input.subtopic ?? input.task.subtopic;
  const sections: string[] = [
    '[SIDERA Task Handoff]',
    `- Task ID: ${input.task.taskId}`,
    `- Title: ${input.task.title}`,
    `- Category: ${input.task.category}`,
    ...(effectiveSubtopic ? [`- Subtopic: ${effectiveSubtopic}`] : []),
    `- Handoff Kind: ${input.kind} (from: ${input.fromActor})`,
    `- Workspace: ${input.worktreePath}${input.branch ? ` (branch: ${input.branch})` : ''}`,
    ''
  ];

  const isolatedWorkstreams =
    'projectOverview' in input.space
      ? input.space.projectOverview.workstreams.filter((w) => w.isolatedExperiment)
      : [];
  const conventionsBlock = formatProjectConventionsBlock(input.space.conventions, {
    isolatedWorkstreams,
    currentBranch: input.branch
  });
  if (conventionsBlock !== null) {
    sections.push('## Project Collaboration Conventions', conventionsBlock, '');
  }
  if (input.task.goalSummary.trim() !== '') {
    sections.push('## Task Goal', input.task.goalSummary.trim(), '');
  }
  if (input.task.progressSummary.trim() !== '') {
    sections.push('## Latest Progress', input.task.progressSummary.trim(), '');
  }
  if (input.note.trim() !== '') {
    sections.push('## Handoff Note', input.note.trim(), '');
  }
  if (input.task.demandId !== null) {
    if (input.demand !== undefined && input.demand.status !== 'archived') {
      const dLines: string[] = [`## Current Demand (${input.demand.demandId}: ${input.demand.title})`];
      if (input.demand.isolatedExperiment) {
        dLines.push('- Isolated Experiment: true — NEVER auto-merge or auto-archive this demand.');
      }
      if (input.demand.allowPaths.length > 0) {
        dLines.push(`- Allowed Paths: ${input.demand.allowPaths.join(', ')}`);
      }
      if (input.demand.briefMarkdown.trim() !== '') {
        dLines.push(
          '',
          truncateText(input.demand.briefMarkdown.trim(), DEMAND_LIMITS.preambleBriefMaxChars)
        );
      }
      sections.push(...dLines, '');
    }
  } else if (input.space.blackboardMarkdown.trim() !== '') {
    sections.push(
      '## Project Blackboard Excerpt',
      truncateText(input.space.blackboardMarkdown.trim(), 2000),
      ''
    );
  }
  if (input.share !== undefined) {
    sections.push(
      '## Shared Conversation Context',
      `- Share ID: ${input.share.shareId} (${input.share.snapshotTurnCount} turn(s) indexed)`,
      ''
    );
    if (input.share.summaryMarkdown.trim() !== '') {
      sections.push(input.share.summaryMarkdown.trim(), '');
    }
    if (input.share.searchable) {
      sections.push(
        'Retrieve detailed turns from the previous conversation on demand via SIDERA CLI:',
        `- \`sidera task search-shared ${input.share.shareId} "<keywords>" --json\``,
        `- \`sidera task read-shared ${input.share.shareId} --turn <N> --window 1 --json\``,
        ''
      );
    }
  }
  sections.push(
    `When progress updates or handoff is needed, use \`sidera task update ${input.task.taskId} --progress "..." --json\`.`
  );
  return sections.join('\n').trim();
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeShareEnvelopeBody(body: string): string {
  return body.replace(/<\/sidera_conversation_share\s*>/gi, '&lt;/sidera_conversation_share&gt;');
}

function buildShareChatEnvelope(share: TaskShare, sender: 'human' | 'agent'): string {
  const turnsCount =
    share.mode === 'selected_turns' ? share.selectedTurns.length : share.snapshotTurnCount;
  const sourceTitle = share.sourceTitle.trim() !== '' ? share.sourceTitle : share.title;
  const titleAttr =
    share.title.trim() !== '' && share.title.trim() !== sourceTitle.trim()
      ? ` title="${escapeXmlAttr(share.title.trim())}"`
      : '';
  const openTag =
    `<sidera_conversation_share` +
    ` id="${escapeXmlAttr(share.shareId)}"` +
    ` source_chat="${escapeXmlAttr(share.sourceChatId)}"` +
    ` source_title="${escapeXmlAttr(sourceTitle)}"` +
    `${titleAttr}` +
    ` mode="${share.mode}"` +
    ` turns="${turnsCount}"` +
    ` searchable="${share.searchable ? 'true' : 'false'}"` +
    ` sender="${sender}">`;

  const bodyLines: string[] = [];
  if (share.mode === 'selected_turns' && share.selectedTurns.length > 0) {
    bodyLines.push('### Selected Turns');
    for (const turn of share.selectedTurns) {
      bodyLines.push('', `**Turn #${turn.turnIndex}**`);
      if (turn.userText.trim() !== '') {
        bodyLines.push(`> User: ${turn.userText.trim()}`);
      }
      if (turn.assistantText.trim() !== '') {
        bodyLines.push(`Assistant: ${turn.assistantText.trim()}`);
      }
    }
  } else if (share.summaryMarkdown.trim() !== '') {
    bodyLines.push(share.summaryMarkdown.trim());
  }

  if (share.searchable) {
    if (bodyLines.length > 0) bodyLines.push('');
    bodyLines.push(
      'On-demand history search authorized for this snapshot:',
      `- \`sidera task search-shared ${share.shareId} "<keywords>" --json\``,
      `- \`sidera task read-shared ${share.shareId} --turn <N> --window 1 --json\``
    );
  }

  const safeBody = escapeShareEnvelopeBody(bodyLines.join('\n').trim());
  return safeBody === ''
    ? `${openTag}\n</sidera_conversation_share>`
    : `${openTag}\n${safeBody}\n</sidera_conversation_share>`;
}

function appendShareNote(envelope: string, note: string): string {
  const trimmed = note.trim();
  return trimmed === '' ? envelope : `${envelope}\n\n${trimmed}`;
}

/**
 * Pure domain coordinator for SIDERA Project Task Space, role handoffs,
 * live Agent execution pulse projection, and dual-mode conversation sharing.
 *
 * All external runtime/chat/catalog/git interactions flow strictly through the
 * injected `TaskExecutionBridge`.
 */
export class TaskSpaceCoordinator {
  readonly #store: TaskSpaceStore;
  readonly #retriever: TaskConversationRetriever;
  readonly #bridge: TaskExecutionBridge;
  readonly #now: () => string;
  readonly #onMutated: ((event: TaskSpaceMutationEvent) => void) | undefined;

  constructor(options: TaskSpaceCoordinatorOptions) {
    this.#store = options.store;
    this.#retriever = options.retriever;
    this.#bridge = options.bridge;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#onMutated = options.onMutated;
  }

  async listProjectSummaries(
    caller: TaskSpaceCaller
  ): Promise<readonly ProjectTaskSpaceSummaryWithGates[]> {
    const spaces = this.#store.listSpaces();
    const allTasks = this.#store.listAllActiveTasks();
    const allDemands = this.#store.listAllDemands();
    const blackboardShareCounts = this.#store.countBlackboardSharesByProject();

    const allowedProjectKey =
      caller.mode === 'agent_session' ? (caller.projectKey ?? null) : undefined;
    if (caller.mode === 'agent_session' && allowedProjectKey === null) {
      return [];
    }

    const filteredSpaces =
      allowedProjectKey === undefined
        ? spaces
        : spaces.filter((space) => space.projectKey === allowedProjectKey);
    const filteredTasks =
      allowedProjectKey === undefined
        ? allTasks
        : allTasks.filter((task) => task.projectKey === allowedProjectKey);
    const filteredDemands =
      allowedProjectKey === undefined
        ? allDemands
        : allDemands.filter((demand) => demand.projectKey === allowedProjectKey);

    const demandsByProject = new Map<string, DemandRecord[]>();
    for (const demand of filteredDemands) {
      let bucket = demandsByProject.get(demand.projectKey);
      if (bucket === undefined) {
        bucket = [];
        demandsByProject.set(demand.projectKey, bucket);
      }
      bucket.push(demand);
    }

    // Single $O(1)$ batch pulse lookup across all active tasks.
    const projectedTasks = await this.#projectTaskViews(filteredTasks);
    const tasksByProject = new Map<string, TaskItemView[]>();
    for (const view of projectedTasks) {
      let bucket = tasksByProject.get(view.projectKey);
      if (bucket === undefined) {
        bucket = [];
        tasksByProject.set(view.projectKey, bucket);
      }
      bucket.push(view);
    }

    const spaceByProject = new Map<string, ProjectTaskSpaceWithOverview>();
    for (const space of filteredSpaces) {
      spaceByProject.set(space.projectKey, space);
    }

    const projectKeys = new Set<string>([
      ...spaceByProject.keys(),
      ...tasksByProject.keys(),
      ...demandsByProject.keys()
    ]);

    const summaries: ProjectTaskSpaceSummaryWithGates[] = [];
    for (const projectKey of projectKeys) {
      const space = spaceByProject.get(projectKey);
      const views = tasksByProject.get(projectKey) ?? [];
      const projectDemands = demandsByProject.get(projectKey) ?? [];
      const pendingGatesCount = countCombinedPendingGates(
        space?.projectOverview.workstreams,
        projectDemands
      );
      const stats = computeStats(views, pendingGatesCount);
      const hasBlackboard =
        (space?.blackboardMarkdown.trim().length ?? 0) > 0 ||
        (blackboardShareCounts.get(projectKey) ?? 0) > 0;
      const managerRoleId = space?.managerRoleId ?? null;
      const hasConventions =
        space !== undefined && hasNonDefaultConventions(space.conventions);
      const hasRoster = space !== undefined && hasAnyRosterMember(space.roster);
      const hasOverview = space !== undefined && hasProjectOverviewContent(space.projectOverview);
      const hasAgentPool = space !== undefined && hasNonDefaultAgentPool(space.agentPool);
      const hasDemands = projectDemands.length > 0;

      // Silent empty-state invariant: omit projects with 0 tasks/demands, empty blackboard/overview, no bound manager/roster, and default conventions/pool.
      if (
        stats.total === 0 &&
        !hasDemands &&
        !hasBlackboard &&
        managerRoleId === null &&
        !hasConventions &&
        !hasRoster &&
        !hasOverview &&
        !hasAgentPool
      ) {
        continue;
      }

      summaries.push({
        projectKey,
        displayName: space?.displayName ?? (path.basename(projectKey) || projectKey),
        total: stats.total,
        backlog: stats.backlog,
        inProgress: stats.inProgress,
        needsMe: stats.needsMe,
        done: stats.done,
        pendingGatesCount,
        hasBlackboard,
        managerRoleId
      });
    }

    return summaries;
  }

  async getProjectBoard(
    projectInput: string | undefined,
    caller: TaskSpaceCaller
  ): Promise<ProjectTaskBoardViewWithHome> {
    const identity = await this.#resolveProjectForRequest(projectInput, caller);
    const nowIso = this.#now();
    let persistedSpace = this.#store.getSpace(identity.projectKey);
    if (persistedSpace !== undefined) {
      const migration = this.#store.migrateLegacyWorkstreamsToDemandsIfNeeded(
        identity.projectKey,
        nowIso
      );
      if (migration.blackboardCleared) {
        persistedSpace = this.#store.getSpace(identity.projectKey);
      }
    }
    const space: ProjectTaskSpaceWithOverview =
      persistedSpace ?? defaultProjectSpace(identity.projectKey, identity.displayName, nowIso);

    const allRawTasks = this.#store.listTasksByProject(identity.projectKey, { includeArchived: true });
    const rawDemands = this.#store.listDemandsByProject(identity.projectKey, { includeArchived: true });
    const extraTaskChatIds = [
      ...new Set(
        allRawTasks.map((t) => t.activeChatId).filter((id): id is string => id !== null)
      )
    ];

    const [projectedResult, detectedDocPaths, resolvedRoster, allRoles, activities] =
      await Promise.all([
        this.#projectTaskViewsWithExtraChats(
          allRawTasks,
          space.managerChatId !== null ? [space.managerChatId] : []
        ),
        this.#bridge.detectProjectDocs !== undefined
          ? this.#bridge.detectProjectDocs(identity.projectKey).catch(() => [] as readonly string[])
          : Promise.resolve([] as readonly string[]),
        this.#resolveProjectRoster(space),
        this.#loadAllRolesMap(rawDemands, allRawTasks, space),
        this.#bridge.listProjectActivity !== undefined
          ? this.#bridge
              .listProjectActivity(identity.projectKey, extraTaskChatIds)
              .catch(() => [] as readonly TaskBridgeChatActivity[])
          : Promise.resolve([] as readonly TaskBridgeChatActivity[])
      ]);

    const allProjectedTasks = projectedResult.views;
    const tasks = allProjectedTasks.filter((t) => t.archivedAt === null);
    const { demands, agentPool, demandCounts } = this.#projectDemandsAndPool(
      space,
      rawDemands,
      allProjectedTasks,
      allRoles,
      activities
    );
    const stats = computeStats(
      tasks,
      countCombinedPendingGates(space.projectOverview.workstreams, rawDemands)
    );
    const blackboardShares = this.#store.listBlackboardSharesByProject(identity.projectKey);

    let managerChatPulse: TaskExecutionPulse | null = null;
    if (space.managerChatId !== null) {
      const rawPulse = projectedResult.pulseMap.get(space.managerChatId);
      if (rawPulse !== undefined) {
        const sessionDetached = !rawPulse.exists || rawPulse.archived;
        managerChatPulse = { ...rawPulse, sessionDetached };
      } else {
        managerChatPulse = {
          chatId: space.managerChatId,
          exists: false,
          archived: false,
          title: '',
          runState: 'idle',
          sessionDetached: true
        };
      }
    }

    return {
      space,
      projectOverview: space.projectOverview,
      panorama: computeProjectPanorama(space, identity.branch, tasks),
      currentBranch: identity.branch,
      isWorktree: identity.isWorktree,
      stats,
      tasks,
      demands,
      agentPool,
      demandCounts,
      blackboardShares,
      detectedDocPaths,
      managerChatPulse,
      resolvedRoster
    };
  }

  async listTasks(
    projectInput: string | undefined,
    filter: ListTasksFilter,
    caller: TaskSpaceCaller
  ): Promise<{
    readonly projectKey: string;
    readonly displayName: string;
    readonly stats: TaskSpaceStats;
    readonly tasks: readonly TaskItemView[];
  }> {
    if (filter.status !== undefined && !isTaskStatus(filter.status)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid task status '${String(filter.status)}'.`);
    }
    const identity = await this.#resolveProjectForRequest(projectInput, caller);
    const space = this.#store.getSpace(identity.projectKey);
    const rawTasks = this.#store.listTasksByProject(identity.projectKey, {
      includeArchived: filter.includeArchived === true
    });
    const projected = await this.#projectTaskViews(rawTasks);
    let filtered =
      filter.status === undefined
        ? projected
        : projected.filter((item) => item.effectiveStatus === filter.status);
    if (filter.demandId !== undefined) {
      const targetDemandId = filter.demandId.trim();
      filtered = filtered.filter((item) => item.demandId === targetDemandId);
    }

    return {
      projectKey: identity.projectKey,
      displayName: space?.displayName ?? identity.displayName,
      stats: computeStats(projected),
      tasks: filtered
    };
  }

  async updateProjectBoard(
    input: UpdateProjectBoardWithOverviewInput,
    caller: TaskSpaceCaller
  ): Promise<ProjectTaskSpaceWithOverview> {
    this.#assertCanMutate(caller);
    const identity = await this.#resolveProjectForRequest(input.project, caller);

    if (input.blackboardMarkdown !== undefined && input.appendBlackboardMarkdown !== undefined) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Provide either 'blackboardMarkdown' or 'appendBlackboardMarkdown', not both."
      );
    }

    let displayName: string | undefined;
    if (input.displayName !== undefined) {
      displayName = assertCleanBoundedText(
        input.displayName,
        'displayName',
        TASK_SPACE_LIMITS.maxDisplayNameChars * 4,
        { maxChars: TASK_SPACE_LIMITS.maxDisplayNameChars }
      ).trim();
    }

    let blackboardMarkdown: string | undefined;
    if (input.blackboardMarkdown !== undefined) {
      blackboardMarkdown = assertCleanBoundedText(
        input.blackboardMarkdown,
        'blackboardMarkdown',
        TASK_SPACE_LIMITS.maxBlackboardBytes,
        { allowEmpty: true }
      );
    }

    let appendBlackboardMarkdown: string | undefined;
    if (input.appendBlackboardMarkdown !== undefined) {
      appendBlackboardMarkdown = assertCleanBoundedText(
        input.appendBlackboardMarkdown,
        'appendBlackboardMarkdown',
        TASK_SPACE_LIMITS.maxBlackboardBytes
      );
    }

    let managerRoleId: string | null | undefined;
    if (input.managerRoleId !== undefined) {
      managerRoleId =
        input.managerRoleId === null ? null : await this.#resolveActiveRoleId(input.managerRoleId);
    }

    if (input.managerChatId !== undefined && input.managerChatId !== null) {
      await this.#assertManagerChatInProjectScope(input.managerChatId, identity.projectKey);
    }

    const existingSpace = this.#store.getSpace(identity.projectKey);

    let conventions: ProjectConventionsWithAutonomy | undefined;
    if (input.conventions !== undefined) {
      const baseConventions = existingSpace?.conventions ?? DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY;
      conventions = validateConventionsPatch(baseConventions, input.conventions);
      if (
        caller.mode === 'agent_session' &&
        conventions.autonomyMode !== baseConventions.autonomyMode
      ) {
        throw new TaskSpaceError(
          403,
          'human_approval_required',
          'Only the local owner may change project autonomyMode.'
        );
      }
    }

    let roster: ProjectTeamRoster | undefined;
    if (input.roster !== undefined) {
      const baseRoster = existingSpace?.roster ?? DEFAULT_PROJECT_TEAM_ROSTER;
      const resolveSlot = async (
        val: string | null | undefined,
        fallback: string | null
      ): Promise<string | null> => {
        if (val === undefined) return fallback;
        if (val === null) return null;
        return this.#resolveActiveRoleId(val);
      };
      roster = {
        executorRoleId: await resolveSlot(input.roster.executorRoleId, baseRoster.executorRoleId),
        designerRoleId: await resolveSlot(input.roster.designerRoleId, baseRoster.designerRoleId),
        reviewerRoleId: await resolveSlot(input.roster.reviewerRoleId, baseRoster.reviewerRoleId),
        verifierRoleId: await resolveSlot(input.roster.verifierRoleId, baseRoster.verifierRoleId)
      };
    }

    const nowIso = this.#now();
    let projectOverview: ProjectOverview | undefined;
    if (input.projectOverview !== undefined) {
      const baseOverview = existingSpace?.projectOverview ?? DEFAULT_PROJECT_OVERVIEW;
      projectOverview = validateProjectOverviewPatch(baseOverview, input.projectOverview, nowIso);
      if (caller.mode === 'agent_session' && input.projectOverview.workstreams !== undefined) {
        const effectiveAutonomyMode =
          conventions?.autonomyMode ??
          existingSpace?.conventions.autonomyMode ??
          DEFAULT_AUTONOMY_MODE;
        assertAgentWorkstreamPatchAllowed(
          baseOverview.workstreams,
          projectOverview.workstreams,
          effectiveAutonomyMode
        );
      }
    }

    let agentPool: ProjectAgentPool | undefined;
    if (input.agentPool !== undefined) {
      const basePool = existingSpace?.agentPool ?? DEFAULT_PROJECT_AGENT_POOL;
      let mode = basePool.mode;
      if (input.agentPool.mode !== undefined) {
        if (!isAgentPoolMode(input.agentPool.mode)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Invalid agentPool.mode '${String(input.agentPool.mode)}'.`
          );
        }
        mode = input.agentPool.mode;
      }
      let recruitingPolicy = basePool.recruitingPolicy;
      if (input.agentPool.recruitingPolicy !== undefined) {
        if (!isAgentRecruitingPolicy(input.agentPool.recruitingPolicy)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Invalid agentPool.recruitingPolicy '${String(input.agentPool.recruitingPolicy)}'.`
          );
        }
        recruitingPolicy = input.agentPool.recruitingPolicy;
      }
      let allowedRoleIds = basePool.allowedRoleIds;
      if (input.agentPool.allowedRoleIds !== undefined) {
        if (!Array.isArray(input.agentPool.allowedRoleIds)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            "'agentPool.allowedRoleIds' must be an array of role IDs."
          );
        }
        const resolvedList: string[] = [];
        const seen = new Set<string>();
        for (const rawRef of input.agentPool.allowedRoleIds) {
          const resolvedId = await this.#resolveActiveRoleId(rawRef);
          if (!seen.has(resolvedId)) {
            seen.add(resolvedId);
            resolvedList.push(resolvedId);
          }
        }
        if (resolvedList.length > DEMAND_LIMITS.maxPoolAllowedRoles) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `'agentPool.allowedRoleIds' exceeds maximum limit of ${DEMAND_LIMITS.maxPoolAllowedRoles} entries.`
          );
        }
        allowedRoleIds = resolvedList;
      }
      const resolvePoolHint = async (
        val: string | null | undefined,
        fallback: string | null
      ): Promise<string | null> => {
        if (val === undefined) return fallback;
        if (val === null) return null;
        return this.#resolveActiveRoleId(val);
      };
      const defaultReviewerRoleId = await resolvePoolHint(
        input.agentPool.defaultReviewerRoleId,
        basePool.defaultReviewerRoleId
      );
      const defaultVerifierRoleId = await resolvePoolHint(
        input.agentPool.defaultVerifierRoleId,
        basePool.defaultVerifierRoleId
      );
      if (caller.mode === 'agent_session') {
        if (
          mode !== basePool.mode ||
          recruitingPolicy !== basePool.recruitingPolicy ||
          !sameStringSet(allowedRoleIds, basePool.allowedRoleIds)
        ) {
          throw new TaskSpaceError(
            403,
            'human_approval_required',
            'Only the local owner may change project agentPool mode, recruitingPolicy, or allowedRoleIds.'
          );
        }
        if (mode === 'selected') {
          const effMgr = managerRoleId !== undefined ? managerRoleId : (existingSpace?.managerRoleId ?? null);
          for (const hint of [defaultReviewerRoleId, defaultVerifierRoleId]) {
            if (hint !== null && hint !== effMgr && !allowedRoleIds.includes(hint)) {
              throw new TaskSpaceError(
                403,
                'role_not_in_project_pool',
                `Role '${hint}' is not in the selected Project Agent Pool.`
              );
            }
          }
        }
      }
      agentPool = {
        mode,
        allowedRoleIds,
        recruitingPolicy,
        defaultReviewerRoleId,
        defaultVerifierRoleId
      };
    }

    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'expectedRevision' must be a non-negative integer."
      );
    }

    const updated = this.#store.updateSpace({
      projectKey: identity.projectKey,
      defaultDisplayName: identity.displayName,
      ...(displayName === undefined ? {} : { displayName }),
      ...(managerRoleId === undefined ? {} : { managerRoleId }),
      ...(input.managerChatId === undefined ? {} : { managerChatId: input.managerChatId }),
      ...(blackboardMarkdown === undefined ? {} : { blackboardMarkdown }),
      ...(appendBlackboardMarkdown === undefined ? {} : { appendBlackboardMarkdown }),
      ...(conventions === undefined ? {} : { conventions }),
      ...(roster === undefined ? {} : { roster }),
      ...(projectOverview === undefined ? {} : { projectOverview }),
      ...(agentPool === undefined ? {} : { agentPool }),
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      nowIso
    });

    if (input.projectOverview?.workstreams !== undefined) {
      for (const ws of updated.projectOverview.workstreams) {
        this.#store.syncLegacyMigratedDemandFromWorkstream(identity.projectKey, ws, nowIso);
      }
    }

    this.#emitMutated({ projectKey: updated.projectKey, revision: updated.revision });
    return updated;
  }

  async applyWorkstreamGate(
    input: WorkstreamGateInput,
    caller: TaskSpaceCaller
  ): Promise<WorkstreamGateResult> {
    this.#assertCanMutate(caller);
    if (!isWorkstreamGateAction(input.action)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid workstream gate action '${String(input.action)}'.`
      );
    }
    const identity = await this.#resolveProjectForRequest(input.project, caller);

    const branch = normalizeOptionalOverviewBranch(input.branch, 'branch') ?? null;
    const subtopic = normalizeOptionalSubtopic(input.subtopic) ?? null;
    const key = resolveWorkstreamKey(branch, subtopic);
    if (key === null) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Provide at least one of 'branch' or 'subtopic'."
      );
    }

    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'expectedRevision' must be a non-negative integer."
      );
    }

    let normalizedTitle: string | undefined;
    if (input.title !== undefined) {
      if (/[\r\n]/.test(input.title)) {
        throw new TaskSpaceError(400, 'invalid_request', "'title' must be a single line.");
      }
      normalizedTitle = assertCleanBoundedText(
        input.title,
        'title',
        PROJECT_OVERVIEW_LIMITS.maxWorkstreamTitleChars * 4,
        { maxChars: PROJECT_OVERVIEW_LIMITS.maxWorkstreamTitleChars }
      ).trim();
    }

    let normalizedSummary: string | undefined;
    if (input.summary !== undefined) {
      normalizedSummary = assertCleanBoundedText(
        input.summary,
        'summary',
        PROJECT_OVERVIEW_LIMITS.maxWorkstreamSummaryBytes,
        { allowEmpty: true }
      );
    }

    if (input.action === 'set_isolated' && typeof input.isolatedExperiment !== 'boolean') {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'isolatedExperiment' boolean is required for action 'set_isolated'."
      );
    }

    if (
      (input.action === 'approve_plan' || input.action === 'approve_merge') &&
      caller.mode !== 'local_owner'
    ) {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        `Action '${input.action}' requires human (local_owner) approval.`
      );
    }

    const nowIso = this.#now();
    const existingSpace = this.#store.getSpace(identity.projectKey);
    const baseSpace =
      existingSpace ?? defaultProjectSpace(identity.projectKey, identity.displayName, nowIso);
    if (input.expectedRevision !== undefined && baseSpace.revision !== input.expectedRevision) {
      throw new TaskSpaceError(
        409,
        'revision_conflict',
        `Expected task space revision ${input.expectedRevision}, but current revision is ${baseSpace.revision}.`
      );
    }

    const existingList = baseSpace.projectOverview.workstreams;
    const existingIdx = existingList.findIndex((w) => w.key === key);
    if (existingIdx === -1 && existingList.length >= PROJECT_OVERVIEW_LIMITS.maxWorkstreams) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'projectOverview.workstreams' exceeds maximum limit of ${PROJECT_OVERVIEW_LIMITS.maxWorkstreams} entries.`
      );
    }

    const prev: ProjectWorkstreamRecord =
      existingIdx >= 0
        ? existingList[existingIdx]!
        : {
            key,
            branch,
            subtopic,
            title: normalizedTitle ?? subtopic ?? branch ?? key,
            gateState: 'active',
            isolatedExperiment: false,
            planSummary: '',
            mergeSummary: '',
            updatedAt: nowIso,
            archivedAt: null
          };

    let gateState = prev.gateState;
    let isolatedExperiment = prev.isolatedExperiment;
    let planSummary = prev.planSummary;
    let mergeSummary = prev.mergeSummary;
    let archivedAt = prev.archivedAt;

    switch (input.action) {
      case 'request_plan':
        gateState = 'awaiting_plan_approval';
        archivedAt = null;
        if (normalizedSummary !== undefined) planSummary = normalizedSummary.trim();
        break;
      case 'approve_plan':
        gateState = 'active';
        archivedAt = null;
        if (normalizedSummary !== undefined) planSummary = normalizedSummary.trim();
        break;
      case 'request_merge':
        gateState = 'awaiting_merge_approval';
        archivedAt = null;
        if (normalizedSummary !== undefined) mergeSummary = normalizedSummary.trim();
        break;
      case 'approve_merge':
        gateState = 'merged_archived';
        archivedAt = prev.archivedAt ?? nowIso;
        if (normalizedSummary !== undefined) mergeSummary = normalizedSummary.trim();
        break;
      case 'rework':
        gateState = 'active';
        archivedAt = null;
        if (normalizedSummary !== undefined && normalizedSummary.trim() !== '') {
          if (prev.gateState === 'awaiting_plan_approval') {
            planSummary = appendWorkstreamNote(planSummary, '返工', normalizedSummary);
          } else {
            mergeSummary = appendWorkstreamNote(mergeSummary, '返工', normalizedSummary);
          }
        }
        break;
      case 'set_isolated': {
        const target = input.isolatedExperiment!;
        if (caller.mode === 'agent_session' && prev.isolatedExperiment && !target) {
          throw new TaskSpaceError(
            403,
            'branch_isolated_experiment',
            'Only the local owner may lift isolatedExperiment protection on a branch.'
          );
        }
        isolatedExperiment = target;
        break;
      }
      case 'archive':
        if (caller.mode === 'agent_session') {
          if (prev.isolatedExperiment) {
            throw new TaskSpaceError(
              403,
              'branch_isolated_experiment',
              '该子话题分支标记为仅实验隔离，禁止自动合入归档。'
            );
          }
          if (
            baseSpace.conventions.autonomyMode !== 'full_local_auto' &&
            prev.gateState !== 'merged_archived'
          ) {
            throw new TaskSpaceError(
              403,
              'merge_approval_required',
              '当前放权模式要求合入前人工确认，请先调用 request_merge 等待批准。'
            );
          }
        }
        gateState = 'merged_archived';
        archivedAt = prev.archivedAt ?? nowIso;
        if (normalizedSummary !== undefined) mergeSummary = normalizedSummary.trim();
        break;
      case 'unarchive':
        gateState = 'active';
        archivedAt = null;
        if (normalizedSummary !== undefined && normalizedSummary.trim() !== '') {
          mergeSummary = appendWorkstreamNote(mergeSummary, '重新打开', normalizedSummary);
        }
        break;
    }

    if (
      caller.mode === 'agent_session' &&
      isPendingApprovalGate(prev.gateState) &&
      gateState !== prev.gateState
    ) {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        `Pending human approval gate '${prev.gateState}' requires human (local_owner) confirmation.`
      );
    }

    const nextRecord: ProjectWorkstreamRecord = {
      key,
      branch: branch ?? prev.branch,
      subtopic: subtopic ?? prev.subtopic,
      title: normalizedTitle ?? prev.title,
      gateState,
      isolatedExperiment,
      planSummary,
      mergeSummary,
      updatedAt: nowIso,
      archivedAt
    };

    const nextWorkstreams =
      existingIdx >= 0
        ? existingList.map((w, i) => (i === existingIdx ? nextRecord : w))
        : [...existingList, nextRecord];

    const updated = this.#store.updateSpace({
      projectKey: identity.projectKey,
      defaultDisplayName: identity.displayName,
      projectOverview: {
        ...baseSpace.projectOverview,
        workstreams: nextWorkstreams
      },
      expectedRevision: baseSpace.revision,
      nowIso
    });

    this.#store.syncLegacyMigratedDemandFromWorkstream(identity.projectKey, nextRecord, nowIso);
    this.#emitMutated({ projectKey: updated.projectKey, revision: updated.revision });
    return { space: updated, workstream: nextRecord };
  }

  async createTask(input: CreateTaskInput, caller: TaskSpaceCaller): Promise<TaskItemView> {
    this.#assertCanMutate(caller);
    const identity = await this.#resolveProjectForRequest(input.project, caller);

    const title = assertCleanBoundedText(
      input.title,
      'title',
      TASK_SPACE_LIMITS.maxTitleChars * 4,
      { maxChars: TASK_SPACE_LIMITS.maxTitleChars }
    ).trim();

    const category: TaskCategory = input.category ?? 'feature';
    if (!isTaskCategory(category)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid category '${String(category)}'.`);
    }

    const status: TaskStatus = input.status ?? 'backlog';
    if (!isTaskStatus(status)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid status '${String(status)}'.`);
    }

    let needsMeReason: TaskNeedsMeReason | null = null;
    if (input.needsMeReason !== undefined && input.needsMeReason !== null) {
      if (!isTaskNeedsMeReason(input.needsMeReason)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid needsMeReason '${String(input.needsMeReason)}'.`
        );
      }
      needsMeReason = input.needsMeReason;
    } else if (status === 'needs_me') {
      needsMeReason = 'manual';
    }

    const goalSummary =
      input.goalSummary === undefined
        ? ''
        : assertCleanBoundedText(
            input.goalSummary,
            'goalSummary',
            TASK_SPACE_LIMITS.maxGoalSummaryBytes,
            { allowEmpty: true }
          );
    const progressSummary =
      input.progressSummary === undefined
        ? ''
        : assertCleanBoundedText(
            input.progressSummary,
            'progressSummary',
            TASK_SPACE_LIMITS.maxProgressSummaryBytes,
            { allowEmpty: true }
          );

    if (input.dispatchToManager === true && input.assignRoleId !== undefined) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Provide either 'dispatchToManager' or 'assignRoleId', not both."
      );
    }

    const existingSpace = this.#store.getSpace(identity.projectKey);
    if (input.dispatchToManager === true && !existingSpace?.managerRoleId) {
      throw new TaskSpaceError(
        400,
        'manager_not_configured',
        `Project '${identity.displayName}' does not have a default Manager role configured.`
      );
    }

    const ownerRoleId =
      input.ownerRoleId !== undefined && input.ownerRoleId !== null
        ? await this.#resolveActiveRoleId(input.ownerRoleId)
        : null;

    let validatedAssignRoleId: string | undefined;
    if (input.assignRoleId !== undefined) {
      validatedAssignRoleId = await this.#resolveActiveRoleId(input.assignRoleId);
    }

    let resolvedWorktreePath: string | null = input.worktreePath ?? null;
    let resolvedBranch: string | null = input.branch ?? null;
    if (resolvedWorktreePath !== null) {
      const wtId = await this.#bridge.resolveProjectIdentity(resolvedWorktreePath);
      if (wtId.projectKey !== identity.projectKey) {
        throw new TaskSpaceError(
          403,
          'task_project_forbidden',
          'Task worktree directory must belong to the same project repository.'
        );
      }
      if (resolvedBranch === null && wtId.branch !== null) {
        resolvedBranch = wtId.branch;
      }
    }

    if (input.activeChatId !== undefined && input.activeChatId !== null) {
      await this.#assertTargetChatInProjectScope(input.activeChatId, identity.projectKey, caller);
    }

    const subtopic = normalizeOptionalSubtopic(input.subtopic) ?? null;
    const commitSha = normalizeOptionalCommitSha(input.commitSha) ?? null;
    const verificationStatus: TaskVerificationStatus = input.verificationStatus ?? 'unverified';
    if (!isTaskVerificationStatus(verificationStatus)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid verificationStatus '${String(verificationStatus)}'.`
      );
    }
    const verificationSummary =
      input.verificationSummary === undefined
        ? ''
        : assertCleanBoundedText(
            input.verificationSummary,
            'verificationSummary',
            TASK_SPACE_LIMITS.maxVerificationSummaryBytes,
            { allowEmpty: true }
          );
    const dependsOnTaskIds =
      input.dependsOnTaskIds === undefined
        ? []
        : this.#validateTaskDependencies(identity.projectKey, undefined, input.dependsOnTaskIds);

    const rawDemandId =
      input.demandId === undefined || input.demandId === null ? null : input.demandId.trim();
    const createNewDemand = rawDemandId === 'new';
    let resolvedDemandId: string | null = null;
    if (rawDemandId !== null && !createNewDemand) {
      if (rawDemandId === '') {
        throw new TaskSpaceError(400, 'invalid_request', "'demandId' cannot be empty.");
      }
      const existingDemand = this.#requireDemandInProject(rawDemandId, identity.projectKey);
      resolvedDemandId = existingDemand.demandId;
    }

    const nowIso = this.#now();
    let task: TaskItem;
    let createdDemandRecord: DemandRecord | undefined;
    if (createNewDemand) {
      const demandTitle = title.replace(/[\r\n]+/g, ' ').trim();
      const createdPair = this.#store.createDemandAndTask(
        {
          projectKey: identity.projectKey,
          defaultDisplayName: identity.displayName,
          title: demandTitle,
          status: 'active',
          nextStepText: '',
          nextStepOwner: input.dispatchToManager === true ? 'manager' : 'none',
          briefMarkdown: truncateUtf8Bytes(goalSummary, DEMAND_LIMITS.maxBriefBytes),
          leadRoleId: ownerRoleId,
          branches: resolvedBranch !== null ? [resolvedBranch] : [],
          allowPaths: [],
          isolatedExperiment: false,
          autonomyModeOverride: null,
          proposedRoles: [],
          nowIso
        },
        {
          projectKey: identity.projectKey,
          defaultDisplayName: identity.displayName,
          title,
          category,
          status,
          needsMeReason,
          goalSummary,
          progressSummary,
          ownerRoleId,
          activeChatId: input.activeChatId ?? null,
          activeDispatchId: input.activeDispatchId ?? null,
          worktreePath: resolvedWorktreePath,
          branch: resolvedBranch,
          subtopic,
          dependsOnTaskIds,
          commitSha,
          verificationStatus,
          verificationSummary,
          nowIso
        }
      );
      task = createdPair.task;
      createdDemandRecord = createdPair.demand;
    } else {
      const created = this.#store.createTask({
        projectKey: identity.projectKey,
        defaultDisplayName: identity.displayName,
        demandId: resolvedDemandId,
        title,
        category,
        status,
        needsMeReason,
        goalSummary,
        progressSummary,
        ownerRoleId,
        activeChatId: input.activeChatId ?? null,
        activeDispatchId: input.activeDispatchId ?? null,
        worktreePath: resolvedWorktreePath,
        branch: resolvedBranch,
        subtopic,
        dependsOnTaskIds,
        commitSha,
        verificationStatus,
        verificationSummary,
        nowIso
      });
      task = created.task;
      if (resolvedDemandId !== null && resolvedBranch !== null) {
        this.#store.appendBranchToDemand(resolvedDemandId, resolvedBranch, nowIso);
      }
    }

    if (input.dispatchToManager === true || validatedAssignRoleId !== undefined) {
      try {
        const handoffResult = await this.handoffTask(
          task.taskId,
          input.dispatchToManager === true
            ? {
                kind: 'assign_manager',
                ...(input.note === undefined ? {} : { note: input.note }),
                ...(input.operationId === undefined ? {} : { operationId: input.operationId })
              }
            : {
                kind: 'assign_role',
                toRoleId: validatedAssignRoleId!,
                ...(input.note === undefined ? {} : { note: input.note }),
                ...(input.operationId === undefined ? {} : { operationId: input.operationId })
              },
          caller
        );
        if (createdDemandRecord !== undefined) {
          const demandView = await this.#projectSingleDemand(createdDemandRecord.demandId);
          return Object.assign({}, handoffResult.task, { demand: demandView });
        }
        return handoffResult.task;
      } catch (error) {
        try {
          this.#store.deleteTask(task.taskId);
        } catch {
          // Best-effort rollback of freshly created task on failed one-step dispatch.
        }
        if (createdDemandRecord !== undefined) {
          try {
            this.#store.deleteDemand(createdDemandRecord.demandId);
          } catch {
            // Best-effort rollback of freshly created demand on failed one-step dispatch.
          }
        }
        throw error;
      }
    }

    this.#emitMutated({
      projectKey: task.projectKey,
      taskId: task.taskId,
      ...(createdDemandRecord === undefined ? {} : { demandId: createdDemandRecord.demandId }),
      revision: task.revision
    });
    const [projected] = await this.#projectTaskViews([task]);
    if (createdDemandRecord !== undefined) {
      const demandView = await this.#projectSingleDemand(createdDemandRecord.demandId);
      return Object.assign({}, projected!, { demand: demandView });
    }
    return projected!;
  }

  async getTaskDetail(taskId: string, caller: TaskSpaceCaller): Promise<TaskDetailView> {
    const task = this.#requireTaskInScope(taskId, caller);
    const space =
      this.#store.getSpace(task.projectKey) ??
      defaultProjectSpace(
        task.projectKey,
        path.basename(task.projectKey) || task.projectKey,
        task.createdAt
      );
    const [projected] = await this.#projectTaskViews([task]);
    const handoffs = this.#store.listHandoffsByTask(task.taskId);
    const shares = this.#store.listSharesByTask(task.taskId);

    return {
      task: projected!,
      space,
      handoffs,
      shares
    };
  }

  async updateTask(
    taskId: string,
    input: UpdateTaskInput,
    caller: TaskSpaceCaller
  ): Promise<TaskItemView> {
    this.#assertCanMutate(caller);
    const existing = this.#requireTaskInScope(taskId, caller);

    let title: string | undefined;
    if (input.title !== undefined) {
      title = assertCleanBoundedText(
        input.title,
        'title',
        TASK_SPACE_LIMITS.maxTitleChars * 4,
        { maxChars: TASK_SPACE_LIMITS.maxTitleChars }
      ).trim();
    }
    if (input.category !== undefined && !isTaskCategory(input.category)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid category '${String(input.category)}'.`);
    }
    if (input.status !== undefined && !isTaskStatus(input.status)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid status '${String(input.status)}'.`);
    }
    if (
      input.needsMeReason !== undefined &&
      input.needsMeReason !== null &&
      !isTaskNeedsMeReason(input.needsMeReason)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid needsMeReason '${String(input.needsMeReason)}'.`
      );
    }

    let goalSummary: string | undefined;
    if (input.goalSummary !== undefined) {
      goalSummary = assertCleanBoundedText(
        input.goalSummary,
        'goalSummary',
        TASK_SPACE_LIMITS.maxGoalSummaryBytes,
        { allowEmpty: true }
      );
    }
    let progressSummary: string | undefined;
    if (input.progressSummary !== undefined) {
      progressSummary = assertCleanBoundedText(
        input.progressSummary,
        'progressSummary',
        TASK_SPACE_LIMITS.maxProgressSummaryBytes,
        { allowEmpty: true }
      );
    }

    let ownerRoleId: string | null | undefined;
    if (input.ownerRoleId !== undefined) {
      ownerRoleId =
        input.ownerRoleId === null ? null : await this.#resolveActiveRoleId(input.ownerRoleId);
    }

    if (input.worktreePath !== undefined && input.worktreePath !== null) {
      const wtId = await this.#bridge.resolveProjectIdentity(input.worktreePath);
      if (wtId.projectKey !== existing.projectKey) {
        throw new TaskSpaceError(
          403,
          'task_project_forbidden',
          'Task worktree directory must belong to the same project repository.'
        );
      }
    }
    if (input.activeChatId !== undefined && input.activeChatId !== null) {
      await this.#assertTargetChatInProjectScope(input.activeChatId, existing.projectKey, caller);
    }

    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'expectedRevision' must be a positive integer."
      );
    }
    if (
      input.sortOrder !== undefined &&
      (typeof input.sortOrder !== 'number' || !Number.isFinite(input.sortOrder))
    ) {
      throw new TaskSpaceError(400, 'invalid_request', "'sortOrder' must be a finite number.");
    }

    const subtopic = normalizeOptionalSubtopic(input.subtopic);
    const commitSha = normalizeOptionalCommitSha(input.commitSha);
    if (
      input.verificationStatus !== undefined &&
      !isTaskVerificationStatus(input.verificationStatus)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid verificationStatus '${String(input.verificationStatus)}'.`
      );
    }
    let verificationSummary: string | undefined;
    if (input.verificationSummary !== undefined) {
      verificationSummary = assertCleanBoundedText(
        input.verificationSummary,
        'verificationSummary',
        TASK_SPACE_LIMITS.maxVerificationSummaryBytes,
        { allowEmpty: true }
      );
    }
    const dependsOnTaskIds =
      input.dependsOnTaskIds === undefined
        ? undefined
        : this.#validateTaskDependencies(
            existing.projectKey,
            existing.taskId,
            input.dependsOnTaskIds
          );

    let demandId: string | null | undefined;
    if (input.demandId !== undefined) {
      if (input.demandId === null) {
        demandId = null;
      } else {
        const trimmedDemandId = input.demandId.trim();
        if (trimmedDemandId === '') {
          throw new TaskSpaceError(400, 'invalid_request', "'demandId' cannot be empty.");
        }
        this.#requireDemandInProject(trimmedDemandId, existing.projectKey);
        demandId = trimmedDemandId;
      }
    }

    const nowIso = this.#now();
    const updated = this.#store.updateTask(
      existing.taskId,
      {
        ...(demandId === undefined ? {} : { demandId }),
        ...(title === undefined ? {} : { title }),
        ...(input.category === undefined ? {} : { category: input.category }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.needsMeReason === undefined ? {} : { needsMeReason: input.needsMeReason }),
        ...(goalSummary === undefined ? {} : { goalSummary }),
        ...(progressSummary === undefined ? {} : { progressSummary }),
        ...(ownerRoleId === undefined ? {} : { ownerRoleId }),
        ...(input.activeChatId === undefined ? {} : { activeChatId: input.activeChatId }),
        ...(input.activeDispatchId === undefined
          ? {}
          : { activeDispatchId: input.activeDispatchId }),
        ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
        ...(input.branch === undefined ? {} : { branch: input.branch }),
        ...(subtopic === undefined ? {} : { subtopic }),
        ...(dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds }),
        ...(commitSha === undefined ? {} : { commitSha }),
        ...(input.verificationStatus === undefined
          ? {}
          : { verificationStatus: input.verificationStatus }),
        ...(verificationSummary === undefined ? {} : { verificationSummary }),
        ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
        ...(input.archived === undefined ? {} : { archived: input.archived })
      },
      input.expectedRevision,
      nowIso
    );

    if (updated.demandId !== null && updated.branch !== null) {
      this.#store.appendBranchToDemand(updated.demandId, updated.branch, nowIso);
    }

    this.#emitMutated({
      projectKey: updated.projectKey,
      taskId: updated.taskId,
      revision: updated.revision
    });
    const [projected] = await this.#projectTaskViews([updated]);
    return projected!;
  }

  async handoffTask(
    taskId: string,
    input: HandoffTaskInput,
    caller: TaskSpaceCaller
  ): Promise<HandoffTaskResult> {
    this.#assertCanMutate(caller);
    if (!isTaskHandoffKind(input.kind)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid handoff kind '${String(input.kind)}'.`);
    }

    const task = this.#requireTaskInScope(taskId, caller);
    if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
      throw new TaskSpaceError(
        409,
        'revision_conflict',
        `Expected task revision ${input.expectedRevision}, but current revision is ${task.revision}.`
      );
    }

    const note =
      input.note === undefined
        ? ''
        : assertCleanBoundedText(input.note, 'note', TASK_SPACE_LIMITS.maxNoteBytes, {
            allowEmpty: true
          });

    const fromActor = this.#callerActorLabel(caller);
    const space =
      this.#store.getSpace(task.projectKey) ??
      defaultProjectSpace(
        task.projectKey,
        path.basename(task.projectKey) || task.projectKey,
        task.createdAt
      );

    // Case 1: Inline reply to pending worker dispatch question
    if (input.kind === 'human_reply') {
      if (note.trim() === '') {
        throw new TaskSpaceError(400, 'invalid_request', "'note' (reply body) is required for human_reply.");
      }
      const [currentView] = await this.#projectTaskViews([task]);
      const dispatchId =
        input.dispatchId ?? currentView?.pulse?.pendingQuestion?.dispatchId ?? task.activeDispatchId;
      const questionId = input.questionId ?? currentView?.pulse?.pendingQuestion?.questionId;
      if (!dispatchId) {
        throw new TaskSpaceError(
          409,
          'no_pending_question',
          `Task '${task.taskId}' does not have an active dispatch with a pending question.`
        );
      }

      await this.#bridge.replyPendingQuestion({
        dispatchId,
        ...(questionId === undefined ? {} : { questionId }),
        answer: note,
        callerMode: caller.mode,
        ...(caller.chatId === undefined ? {} : { callerChatId: caller.chatId }),
        ...(input.operationId === undefined ? {} : { operationId: input.operationId })
      });

      const restoreRunning = task.status === 'needs_me' && task.needsMeReason === 'question';
      const committed = this.#store.commitHandoff({
        taskId: task.taskId,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        kind: 'human_reply',
        fromActor,
        toRoleId: task.ownerRoleId,
        fromChatId: caller.chatId ?? null,
        toChatId: task.activeChatId,
        worktreePath: task.worktreePath,
        branch: task.branch,
        note,
        shareId: null,
        taskUpdates: {
          ...(restoreRunning ? { status: 'in_progress' as const, needsMeReason: null } : {}),
          activeDispatchId: dispatchId
        },
        nowIso: this.#now()
      });

      this.#emitMutated({
        projectKey: committed.task.projectKey,
        taskId: committed.task.taskId,
        revision: committed.task.revision
      });
      const [projected] = await this.#projectTaskViews([committed.task]);
      return { task: projected!, handoff: committed.handoff };
    }

    // Case 2: Human takeover (no external prompt delivery required)
    if (input.kind === 'human_takeover') {
      const nextStatus: TaskStatus = input.nextStatus ?? 'needs_me';
      if (!isTaskStatus(nextStatus)) {
        throw new TaskSpaceError(400, 'invalid_request', `Invalid nextStatus '${String(nextStatus)}'.`);
      }
      if (
        input.needsMeReason !== undefined &&
        input.needsMeReason !== null &&
        !isTaskNeedsMeReason(input.needsMeReason)
      ) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid needsMeReason '${String(input.needsMeReason)}'.`
        );
      }
      const nextWorktree = await this.#resolveHandoffWorktree(
        task,
        input.worktreePath,
        input.branch
      );
      const nextNeedsMeReason: TaskNeedsMeReason | null =
        nextStatus === 'needs_me' ? (input.needsMeReason ?? 'manual') : null;
      const committed = this.#store.commitHandoff({
        taskId: task.taskId,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        kind: 'human_takeover',
        fromActor,
        toRoleId: null,
        fromChatId: task.activeChatId,
        toChatId: null,
        worktreePath: nextWorktree.worktreePath,
        branch: nextWorktree.branch,
        note,
        shareId: null,
        taskUpdates: {
          status: nextStatus,
          needsMeReason: nextNeedsMeReason,
          ownerRoleId: null,
          activeDispatchId: null,
          worktreePath: nextWorktree.worktreePath,
          branch: nextWorktree.branch,
          ...(note.trim() !== '' ? { progressSummary: truncateText(note.trim(), 500) } : {})
        },
        nowIso: this.#now()
      });

      this.#emitMutated({
        projectKey: committed.task.projectKey,
        taskId: committed.task.taskId,
        revision: committed.task.revision
      });
      const [projected] = await this.#projectTaskViews([committed.task]);
      return { task: projected!, handoff: committed.handoff };
    }

    // Case 3: Review verdict (approve -> done, or rework -> deliver rework feedback & resume in_progress)
    if (input.kind === 'review_verdict') {
      const verdict = input.verdict ?? (input.nextStatus === 'in_progress' ? 'rework' : 'approve');
      if (verdict !== 'approve' && verdict !== 'rework') {
        throw new TaskSpaceError(400, 'invalid_request', "'verdict' must be 'approve' or 'rework'.");
      }
      if (verdict === 'approve') {
        const committed = this.#store.commitHandoff({
          taskId: task.taskId,
          ...(input.expectedRevision === undefined
            ? {}
            : { expectedRevision: input.expectedRevision }),
          kind: 'review_verdict',
          fromActor,
          toRoleId: null,
          fromChatId: caller.chatId ?? task.activeChatId,
          toChatId: null,
          worktreePath: task.worktreePath,
          branch: task.branch,
          note: note || 'Approved',
          shareId: null,
          taskUpdates: {
            status: 'done',
            needsMeReason: null,
            activeDispatchId: null,
            ...(note.trim() !== '' ? { progressSummary: truncateText(note.trim(), 500) } : {})
          },
          nowIso: this.#now()
        });
        this.#emitMutated({
          projectKey: committed.task.projectKey,
          taskId: committed.task.taskId,
          revision: committed.task.revision
        });
        const [projected] = await this.#projectTaskViews([committed.task]);
        return { task: projected!, handoff: committed.handoff };
      }

      // Rework verdict: resolve target role or active chat and deliver rework feedback before DB commit
      let targetRoleId: string | null = task.ownerRoleId;
      if (input.toRoleId !== undefined && input.toRoleId !== null) {
        targetRoleId = await this.#resolveActiveRoleId(input.toRoleId);
      }
      const targetChatId = input.toChatId ?? task.activeChatId;
      if (input.toChatId !== undefined && input.toChatId !== null) {
        await this.#assertTargetChatInProjectScope(input.toChatId, task.projectKey, caller);
      }
      if (!targetChatId && !targetRoleId) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "Rework verdict requires an existing active chat or explicit 'toRoleId'."
        );
      }
      const callerDepth = caller.orchestrationDepth ?? 0;
      if (caller.mode === 'agent_session' && callerDepth >= 1 && !targetChatId) {
        throw new TaskSpaceError(
          403,
          'cli_orchestration_depth_exceeded',
          'Agent session is already at orchestrationDepth >= 1 and cannot spawn child role chats.'
        );
      }
      if (targetRoleId !== null) {
        this.#assertRoleAllowedInProjectPool(space, targetRoleId, task.demandId);
      }
      const nextWorktree = await this.#resolveHandoffWorktree(
        task,
        input.worktreePath,
        input.branch
      );
      const worktreeDir = nextWorktree.worktreePath ?? task.projectKey;
      const reworkDemand = task.demandId !== null ? this.#store.getDemand(task.demandId) : undefined;
      const reworkPrompt = buildHandoffPromptCapsule({
        task,
        space,
        ...(reworkDemand === undefined ? {} : { demand: reworkDemand }),
        kind: 'review_verdict (rework)',
        fromActor,
        worktreePath: worktreeDir,
        branch: nextWorktree.branch,
        note: note || 'Please revise based on review feedback.'
      });
      const canCreateReworkChat = !(caller.mode === 'agent_session' && callerDepth >= 1);
      const delivered = await this.#bridge.deliverHandoffPrompt({
        ...(targetChatId ? { targetChatId } : {}),
        ...(targetRoleId && canCreateReworkChat
          ? {
              createIfMissing: {
                roleId: targetRoleId,
                directory: worktreeDir,
                title: `[Task] ${task.title}`,
                topic: space.displayName,
                ...(nextWorktree.branch ? { subtopic: nextWorktree.branch } : {}),
                ...(caller.mode === 'agent_session' && caller.chatId !== undefined
                  ? { parentChatId: caller.chatId, orchestrationDepth: callerDepth + 1 }
                  : {})
              }
            }
          : {}),
        prompt: reworkPrompt,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId })
      });

      const committed = this.#store.commitHandoff({
        taskId: task.taskId,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        kind: 'review_verdict',
        fromActor,
        toRoleId: targetRoleId,
        fromChatId: caller.chatId ?? task.activeChatId,
        toChatId: delivered.chatId,
        worktreePath: nextWorktree.worktreePath,
        branch: nextWorktree.branch,
        note,
        shareId: null,
        taskUpdates: {
          status: 'in_progress',
          needsMeReason: null,
          ownerRoleId: targetRoleId,
          activeChatId: delivered.chatId,
          activeDispatchId: null,
          worktreePath: nextWorktree.worktreePath,
          branch: nextWorktree.branch
        },
        nowIso: this.#now()
      });

      if (committed.task.demandId !== null && nextWorktree.branch !== null) {
        this.#store.appendBranchToDemand(committed.task.demandId, nextWorktree.branch, this.#now());
      }

      this.#emitMutated({
        projectKey: committed.task.projectKey,
        taskId: committed.task.taskId,
        revision: committed.task.revision
      });
      const [projected] = await this.#projectTaskViews([committed.task]);
      return {
        task: projected!,
        handoff: committed.handoff,
        deliveredChatId: delivered.chatId,
        deliveredInputId: delivered.inputId
      };
    }

    // Case 4: assign_manager | assign_role | role_relay
    const rawTargetRole =
      input.kind === 'assign_manager'
        ? (input.toRoleId ?? space.managerRoleId)
        : input.toRoleId;
    if (!rawTargetRole) {
      throw new TaskSpaceError(
        400,
        input.kind === 'assign_manager' ? 'manager_not_configured' : 'invalid_request',
        input.kind === 'assign_manager'
          ? `Project '${space.displayName}' has no default Manager role configured.`
          : `'toRoleId' is required for '${input.kind}'.`
      );
    }

    // Step 1: Validate target role existence, pool membership, and orchestrationDepth fence BEFORE any side effect or Git/disk touch.
    const resolvedRoleId = await this.#resolveActiveRoleId(rawTargetRole);
    this.#assertRoleAllowedInProjectPool(space, resolvedRoleId, task.demandId);
    const normalizedSubtopic = normalizeOptionalSubtopic(input.subtopic);
    const effectiveSubtopic =
      normalizedSubtopic !== undefined ? normalizedSubtopic : task.subtopic;

    if (input.createWorktree === true) {
      if (input.toChatId !== undefined && input.toChatId !== null) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "'createWorktree' cannot be combined with an existing 'toChatId'."
        );
      }
      if (input.worktreePath !== undefined && input.worktreePath !== null) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "'createWorktree' cannot be combined with an explicit 'worktreePath'."
        );
      }
    }

    const preferredTargetChatId =
      input.toChatId ??
      (input.kind === 'assign_manager' && input.createWorktree !== true ? space.managerChatId : null);
    const callerDepth = caller.orchestrationDepth ?? 0;
    if (
      caller.mode === 'agent_session' &&
      callerDepth >= 1 &&
      (input.createWorktree === true || !preferredTargetChatId)
    ) {
      throw new TaskSpaceError(
        403,
        'cli_orchestration_depth_exceeded',
        'Agent session is already at orchestrationDepth >= 1 and cannot create worktrees or spawn child role chats.'
      );
    }

    // Step 2: Validate optional worktreePath OR provision isolated Git worktree fail-closed.
    let nextWorktreePath: string | null;
    let nextBranch: string | null;
    let provisionedWorktreePath: string | undefined;

    if (input.createWorktree === true) {
      if (this.#bridge.provisionWorktree === undefined) {
        throw new TaskSpaceError(
          501,
          'not_supported',
          'Bridge does not support automated Git worktree provisioning.'
        );
      }
      const explicitBranch =
        typeof input.branch === 'string' && input.branch.trim() !== ''
          ? input.branch.trim()
          : undefined;
      const slugSeed = explicitBranch ?? effectiveSubtopic ?? task.title;
      const slug = deriveSafeWorktreeSlug(slugSeed, task.taskId);
      const rawPrefix = space.conventions.branchPrefix.trim();
      const branchPrefix =
        rawPrefix === '' ? 'feat/' : rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
      const targetBranch = explicitBranch ?? `${branchPrefix}${slug}`;
      const rawBase =
        (typeof input.baseBranch === 'string' ? input.baseBranch.trim() : '') ||
        space.conventions.baseBranch.trim();

      const provisioned = await this.#bridge.provisionWorktree({
        repoDir: task.projectKey,
        slug,
        branch: targetBranch,
        ...(rawBase !== '' ? { baseRef: rawBase } : {}),
        caller
      });
      provisionedWorktreePath = provisioned.worktreePath;
      try {
        const wtIdentity = await this.#bridge.resolveProjectIdentity(provisioned.worktreePath);
        if (wtIdentity.projectKey !== task.projectKey) {
          throw new TaskSpaceError(
            403,
            'task_project_forbidden',
            'Provisioned worktree directory does not belong to the task project repository.'
          );
        }
        nextWorktreePath = provisioned.worktreePath;
        nextBranch = provisioned.branch || wtIdentity.branch || targetBranch;
      } catch (error) {
        await this.#bridge
          .rollbackProvisionedWorktree?.(task.projectKey, provisioned.worktreePath)
          .catch(() => undefined);
        throw error;
      }
    } else {
      const nextWorktree = await this.#resolveHandoffWorktree(
        task,
        input.worktreePath,
        input.branch
      );
      nextWorktreePath = nextWorktree.worktreePath;
      nextBranch = nextWorktree.branch;
    }
    if (input.toChatId !== undefined && input.toChatId !== null) {
      await this.#assertTargetChatInProjectScope(input.toChatId, task.projectKey, caller);
    }

    const effectiveWorkDir = nextWorktreePath ?? task.projectKey;
    const fromChatId =
      input.fromChatId ?? (caller.mode === 'agent_session' ? caller.chatId ?? null : null) ?? task.activeChatId;

    // Step 3: Resolve existing shareId or create an automatic searchable snapshot of fromChatId.
    let attachedShare: TaskShare | undefined;
    let createdAutoShareId: string | undefined;

    try {
      if (input.shareId !== undefined && input.shareId !== null) {
        const existingShare = this.#store.getShare(input.shareId);
        if (existingShare === undefined) {
          throw new TaskSpaceError(404, 'share_not_found', `Share '${input.shareId}' was not found.`);
        }
        this.#assertShareCanBeReferenced(existingShare, task.projectKey, caller);
        attachedShare = existingShare;
      } else if (input.shareSourceChat === true && fromChatId !== null) {
        const source = await this.#readAuthorizedSourceChat(fromChatId, caller);
        const cleanTurns = source.turns.map((turn) => ({
          turnIndex: turn.turnIndex,
          userText: redactSharedConversationSecrets(turn.userText),
          assistantText: redactSharedConversationSecrets(turn.assistantText),
          timestamp: turn.timestamp
        }));
        const summaryMarkdown = await this.#summarizeTurnsSafely(fromChatId, source.title, cleanTurns);
        attachedShare = this.#store.createShare({
          projectKey: task.projectKey,
          defaultDisplayName: space.displayName,
          taskId: task.taskId,
          targetKind: 'task',
          targetChatId: null,
          sourceChatId: fromChatId,
          sourceTitle: source.title,
          mode: 'summary_and_index',
          title: `交接快照：${source.title}`,
          summaryMarkdown,
          selectedTurns: [],
          snapshotTurnCount: cleanTurns.length,
          searchable: true,
          indexedTurns: cleanTurns,
          createdBy: fromActor,
          nowIso: this.#now()
        });
        createdAutoShareId = attachedShare.shareId;
      }
    } catch (error) {
      if (provisionedWorktreePath !== undefined) {
        await this.#bridge
          .rollbackProvisionedWorktree?.(task.projectKey, provisionedWorktreePath)
          .catch(() => undefined);
      }
      throw error;
    }

    // Step 4: Assemble clean handoff prompt and deliver FIRST before committing task_items/task_handoffs.
    const handoffDemand = task.demandId !== null ? this.#store.getDemand(task.demandId) : undefined;
    const handoffPrompt = buildHandoffPromptCapsule({
      task,
      space,
      ...(handoffDemand === undefined ? {} : { demand: handoffDemand }),
      kind: input.kind,
      fromActor,
      worktreePath: effectiveWorkDir,
      branch: nextBranch,
      subtopic: effectiveSubtopic,
      note,
      ...(attachedShare === undefined ? {} : { share: attachedShare })
    });

    const canCreateChildChat = !(caller.mode === 'agent_session' && callerDepth >= 1);
    let delivered: { readonly chatId: string; readonly inputId: string };
    try {
      const chatSubtopic = effectiveSubtopic ?? nextBranch ?? undefined;
      delivered = await this.#bridge.deliverHandoffPrompt({
        ...(preferredTargetChatId ? { targetChatId: preferredTargetChatId } : {}),
        ...(canCreateChildChat
          ? {
              createIfMissing: {
                roleId: resolvedRoleId,
                directory: effectiveWorkDir,
                title: `[Task] ${task.title}`,
                topic: space.displayName,
                ...(chatSubtopic ? { subtopic: chatSubtopic } : {}),
                ...(caller.mode === 'agent_session' && caller.chatId !== undefined
                  ? { parentChatId: caller.chatId, orchestrationDepth: callerDepth + 1 }
                  : {})
              }
            }
          : {}),
        prompt: handoffPrompt,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId })
      });
    } catch (error) {
      if (createdAutoShareId !== undefined) {
        try {
          this.#store.deleteShare(createdAutoShareId);
        } catch {
          // Best-effort cleanup of auto-created snapshot on failed delivery.
        }
      }
      if (provisionedWorktreePath !== undefined) {
        await this.#bridge
          .rollbackProvisionedWorktree?.(task.projectKey, provisionedWorktreePath)
          .catch(() => undefined);
      }
      throw error;
    }

    // Step 5: Atomically write task_handoffs + update task_items in a single SQLite transaction.
    const committed = this.#store.commitHandoff({
      taskId: task.taskId,
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      kind: input.kind,
      fromActor,
      toRoleId: resolvedRoleId,
      fromChatId,
      toChatId: delivered.chatId,
      worktreePath: nextWorktreePath,
      branch: nextBranch,
      note,
      shareId: attachedShare?.shareId ?? null,
      taskUpdates: {
        status: 'in_progress',
        needsMeReason: null,
        ownerRoleId: resolvedRoleId,
        activeChatId: delivered.chatId,
        activeDispatchId: null,
        worktreePath: nextWorktreePath,
        branch: nextBranch,
        ...(normalizedSubtopic !== undefined ? { subtopic: effectiveSubtopic } : {})
      },
      nowIso: this.#now()
    });

    if (committed.task.demandId !== null && nextBranch !== null) {
      this.#store.appendBranchToDemand(committed.task.demandId, nextBranch, this.#now());
    }

    this.#emitMutated({
      projectKey: committed.task.projectKey,
      taskId: committed.task.taskId,
      revision: committed.task.revision
    });
    const [projected] = await this.#projectTaskViews([committed.task]);
    return {
      task: projected!,
      handoff: committed.handoff,
      deliveredChatId: delivered.chatId,
      deliveredInputId: delivered.inputId,
      ...(attachedShare === undefined ? {} : { share: attachedShare })
    };
  }

  async previewConversationShare(
    chatId: string,
    options: { readonly generateSummary?: boolean },
    caller: TaskSpaceCaller
  ): Promise<ConversationSharePreview> {
    const source = await this.#readAuthorizedSourceChat(chatId, caller);
    const cleanTurns: TaskConversationTurn[] = source.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      userText: redactSharedConversationSecrets(turn.userText),
      assistantText: redactSharedConversationSecrets(turn.assistantText),
      timestamp: turn.timestamp
    }));

    let summaryDraft: string | undefined;
    if (options.generateSummary === true) {
      summaryDraft = await this.#summarizeTurnsSafely(chatId, source.title, cleanTurns);
    }

    return {
      chatId,
      title: source.title,
      directory: source.directory,
      turnCount: cleanTurns.length,
      turns: cleanTurns,
      ...(summaryDraft === undefined ? {} : { summaryDraft })
    };
  }

  async createConversationShare(
    input: CreateConversationShareInput,
    caller: TaskSpaceCaller
  ): Promise<CreateConversationShareResult> {
    this.#assertCanMutate(caller);
    if (!isTaskShareMode(input.mode)) {
      throw new TaskSpaceError(400, 'invalid_request', `Invalid share mode '${String(input.mode)}'.`);
    }
    if (!isTaskShareTargetKind(input.targetKind)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid targetKind '${String(input.targetKind)}'.`
      );
    }

    const deliveryMode: TaskShareDeliveryMode = input.deliveryMode ?? 'send_now';
    if (!isTaskShareDeliveryMode(deliveryMode)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid deliveryMode '${String(input.deliveryMode)}'.`
      );
    }
    if (deliveryMode === 'stage_draft' && input.targetKind !== 'chat') {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'deliveryMode: stage_draft' is only supported when targetKind is 'chat'."
      );
    }

    const note =
      input.note === undefined
        ? ''
        : assertCleanBoundedText(input.note, 'note', TASK_SPACE_LIMITS.maxNoteBytes, {
            allowEmpty: true
          }).trim();

    const source = await this.#readAuthorizedSourceChat(input.sourceChatId, caller);
    const cleanTurns: TaskConversationTurn[] = source.turns.map((turn) => ({
      turnIndex: turn.turnIndex,
      userText: redactSharedConversationSecrets(turn.userText),
      assistantText: redactSharedConversationSecrets(turn.assistantText),
      timestamp: turn.timestamp
    }));

    // Build selectedTurns and summaryMarkdown according to mode
    const selectedTurns: TaskSelectedTurn[] = [];
    if (input.selectedTurnIndices !== undefined && input.selectedTurnIndices.length > 0) {
      const byIndex = new Map<number, TaskConversationTurn>();
      for (const turn of cleanTurns) byIndex.set(turn.turnIndex, turn);
      const uniqueIndices = [...new Set(input.selectedTurnIndices)].sort((a, b) => a - b);
      for (const idx of uniqueIndices) {
        if (!Number.isInteger(idx) || idx < 1) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Invalid turn index '${String(idx)}'; indices must be positive integers.`
          );
        }
        const matched = byIndex.get(idx);
        if (matched === undefined) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Turn #${idx} does not exist in chat '${input.sourceChatId}' (available: 1..${cleanTurns.length}).`
          );
        }
        selectedTurns.push({
          turnIndex: matched.turnIndex,
          userText: matched.userText,
          assistantText: matched.assistantText
        });
      }
    }

    if (input.mode === 'selected_turns' && selectedTurns.length === 0) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'selectedTurnIndices' must include at least one completed turn when mode is 'selected_turns'."
      );
    }

    let summaryMarkdown: string;
    if (input.summaryMarkdown !== undefined && input.summaryMarkdown.trim() !== '') {
      summaryMarkdown = redactSharedConversationSecrets(
        assertCleanBoundedText(
          input.summaryMarkdown,
          'summaryMarkdown',
          TASK_SPACE_LIMITS.maxSummaryMarkdownBytes
        )
      );
    } else if (input.mode === 'summary_and_index') {
      summaryMarkdown = await this.#summarizeTurnsSafely(
        input.sourceChatId,
        source.title,
        cleanTurns
      );
    } else {
      summaryMarkdown = `精选 ${selectedTurns.length} 轮对话摘录（来自「${source.title}」）`;
    }

    const shareTitle =
      input.title !== undefined && input.title.trim() !== ''
        ? assertCleanBoundedText(input.title, 'title', TASK_SPACE_LIMITS.maxTitleChars * 4, {
            maxChars: TASK_SPACE_LIMITS.maxTitleChars
          }).trim()
        : truncateText(source.title || '对话分享快照', TASK_SPACE_LIMITS.maxTitleChars);

    const searchable = input.searchable ?? input.mode === 'summary_and_index';
    const createdBy = this.#callerActorLabel(caller);
    const nowIso = this.#now();

    // Target 1: Attach to existing task OR convert into a new backlog task card
    if (input.targetKind === 'task') {
      if (input.taskId !== undefined && input.createTask !== undefined) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "Provide either 'taskId' or 'createTask', not both."
        );
      }
      if (input.taskId !== undefined) {
        const task = this.#requireTaskInScope(input.taskId, caller);
        const share = this.#store.createShare({
          projectKey: task.projectKey,
          taskId: task.taskId,
          targetKind: 'task',
          targetChatId: null,
          sourceChatId: input.sourceChatId,
          sourceTitle: source.title,
          mode: input.mode,
          title: shareTitle,
          summaryMarkdown,
          selectedTurns,
          snapshotTurnCount: cleanTurns.length,
          searchable,
          ...(searchable ? { indexedTurns: cleanTurns } : {}),
          createdBy,
          nowIso
        });
        this.#emitMutated({ projectKey: task.projectKey, taskId: task.taskId });
        return { share };
      }

      if (input.createTask !== undefined) {
        const projectDir = input.project ?? source.directory ?? undefined;
        const identity = await this.#resolveProjectForRequest(projectDir, caller);
        const taskTitle = assertCleanBoundedText(
          input.createTask.title,
          'createTask.title',
          TASK_SPACE_LIMITS.maxTitleChars * 4,
          { maxChars: TASK_SPACE_LIMITS.maxTitleChars }
        ).trim();
        const taskCategory: TaskCategory = input.createTask.category ?? 'feature';
        if (!isTaskCategory(taskCategory)) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Invalid task category '${String(taskCategory)}'.`
          );
        }
        const goalSummary =
          input.createTask.goalSummary !== undefined
            ? assertCleanBoundedText(
                input.createTask.goalSummary,
                'createTask.goalSummary',
                TASK_SPACE_LIMITS.maxGoalSummaryBytes,
                { allowEmpty: true }
              )
            : truncateText(summaryMarkdown, 4000);

        const { task } = this.#store.createTask({
          projectKey: identity.projectKey,
          defaultDisplayName: identity.displayName,
          title: taskTitle,
          category: taskCategory,
          status: 'backlog',
          needsMeReason: null,
          goalSummary,
          progressSummary: '',
          ownerRoleId: null,
          activeChatId: null,
          activeDispatchId: null,
          worktreePath: null,
          branch: null,
          subtopic: null,
          dependsOnTaskIds: [],
          commitSha: null,
          verificationStatus: 'unverified',
          verificationSummary: '',
          nowIso
        });

        const share = this.#store.createShare({
          projectKey: identity.projectKey,
          defaultDisplayName: identity.displayName,
          taskId: task.taskId,
          targetKind: 'task',
          targetChatId: null,
          sourceChatId: input.sourceChatId,
          sourceTitle: source.title,
          mode: input.mode,
          title: shareTitle,
          summaryMarkdown,
          selectedTurns,
          snapshotTurnCount: cleanTurns.length,
          searchable,
          ...(searchable ? { indexedTurns: cleanTurns } : {}),
          createdBy,
          nowIso
        });

        this.#emitMutated({
          projectKey: task.projectKey,
          taskId: task.taskId,
          revision: task.revision
        });
        const [projected] = await this.#projectTaskViews([task]);
        return { share, task: projected! };
      }

      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Sharing to targetKind 'task' requires either 'taskId' or 'createTask'."
      );
    }

    // Target 2: Pin to project shared blackboard
    if (input.targetKind === 'blackboard') {
      const projectDir = input.project ?? source.directory ?? undefined;
      const identity = await this.#resolveProjectForRequest(projectDir, caller);
      const share = this.#store.createShare({
        projectKey: identity.projectKey,
        defaultDisplayName: identity.displayName,
        taskId: null,
        targetKind: 'blackboard',
        targetChatId: null,
        sourceChatId: input.sourceChatId,
        sourceTitle: source.title,
        mode: input.mode,
        title: shareTitle,
        summaryMarkdown,
        selectedTurns,
        snapshotTurnCount: cleanTurns.length,
        searchable,
        ...(searchable ? { indexedTurns: cleanTurns } : {}),
        createdBy,
        nowIso
      });
      this.#emitMutated({ projectKey: identity.projectKey });
      return { share };
    }

    // Target 3: Deliver directly to an existing chat or create a new target role chat
    if (input.targetChatId !== undefined && input.createTargetChat !== undefined) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Provide either 'targetChatId' or 'createTargetChat', not both."
      );
    }

    const senderKind: 'human' | 'agent' = caller.mode === 'local_owner' ? 'human' : 'agent';
    let resolvedTargetChatId = input.targetChatId ?? null;
    let projectKey: string | null = null;
    let defaultDisplayName: string | undefined;

    if (input.targetChatId !== undefined) {
      const targetInfo = await this.#bridge.readCompletedTurns(input.targetChatId);
      if (targetInfo === null) {
        throw new TaskSpaceError(
          404,
          'chat_not_found',
          `Target chat '${input.targetChatId}' was not found.`
        );
      }
      if (targetInfo.archived === true) {
        throw new TaskSpaceError(
          409,
          'chat_archived',
          `Target chat '${input.targetChatId}' is archived.`
        );
      }
      if (targetInfo.directory === null) {
        // Daily private chat share: keep projectKey = null so only targetChatId/sourceChatId can access.
        if (caller.mode === 'agent_session') {
          const isSelfOrChild =
            caller.chatId !== undefined &&
            (input.targetChatId === caller.chatId || targetInfo.parentChatId === caller.chatId);
          if (!isSelfOrChild) {
            throw new TaskSpaceError(
              403,
              'share_access_denied',
              'Agent session cannot deliver shares to an unrelated no-directory private chat.'
            );
          }
        }
        if (input.project !== undefined) {
          const identity = await this.#resolveProjectForRequest(input.project, caller);
          projectKey = identity.projectKey;
          defaultDisplayName = identity.displayName;
        } else {
          projectKey = null;
        }
      } else if (input.project !== undefined) {
        const identity = await this.#resolveProjectForRequest(input.project, caller);
        projectKey = identity.projectKey;
        defaultDisplayName = identity.displayName;
      } else {
        const identity = await this.#bridge.resolveProjectIdentity(targetInfo.directory);
        if (caller.mode === 'agent_session') {
          this.#assertProjectScope(caller, identity.projectKey);
        }
        projectKey = identity.projectKey;
        defaultDisplayName = identity.displayName;
      }
    } else if (input.createTargetChat !== undefined) {
      const targetRoleId = await this.#resolveActiveRoleId(input.createTargetChat.roleId);
      let targetDir = input.createTargetChat.directory ?? input.project;
      if (caller.mode === 'agent_session') {
        const identity = await this.#resolveProjectForRequest(targetDir, caller);
        projectKey = identity.projectKey;
        defaultDisplayName = identity.displayName;
        if (targetDir === undefined) {
          targetDir = caller.workspaceDirectory ?? identity.projectKey;
        }
      } else if (targetDir !== undefined) {
        const identity = await this.#resolveProjectForRequest(targetDir, caller);
        projectKey = identity.projectKey;
        defaultDisplayName = identity.displayName;
      }

      if (deliveryMode === 'stage_draft') {
        if (this.#bridge.createEmptyTargetChat === undefined) {
          throw new TaskSpaceError(
            501,
            'not_supported',
            'Bridge does not support creating empty target chats for stage_draft.'
          );
        }
        const createdChat = await this.#bridge.createEmptyTargetChat({
          roleId: targetRoleId,
          ...(targetDir === undefined ? {} : { directory: targetDir }),
          title: input.createTargetChat.title ?? `分享：${shareTitle}`
        });
        const share = this.#store.createShare({
          projectKey,
          ...(defaultDisplayName === undefined ? {} : { defaultDisplayName }),
          taskId: null,
          targetKind: 'chat',
          targetChatId: createdChat.chatId,
          sourceChatId: input.sourceChatId,
          sourceTitle: source.title,
          mode: input.mode,
          title: shareTitle,
          summaryMarkdown,
          selectedTurns,
          snapshotTurnCount: cleanTurns.length,
          searchable,
          ...(searchable ? { indexedTurns: cleanTurns } : {}),
          createdBy,
          nowIso
        });
        const stagedEnvelopeMarkdown = buildShareChatEnvelope(share, senderKind);
        this.#emitMutated({ projectKey });
        return {
          share,
          targetChatId: createdChat.chatId,
          stagedEnvelopeMarkdown
        };
      }

      // Persist share + FTS5 index BEFORE delivery so the new chat can search shareId immediately;
      // roll back on delivery failure and atomically backfill target_chat_id once delivered.
      const createdShare = this.#store.createShare({
        projectKey,
        ...(defaultDisplayName === undefined ? {} : { defaultDisplayName }),
        taskId: null,
        targetKind: 'chat',
        targetChatId: null,
        sourceChatId: input.sourceChatId,
        sourceTitle: source.title,
        mode: input.mode,
        title: shareTitle,
        summaryMarkdown,
        selectedTurns,
        snapshotTurnCount: cleanTurns.length,
        searchable,
        ...(searchable ? { indexedTurns: cleanTurns } : {}),
        createdBy,
        nowIso
      });

      const prompt = appendShareNote(buildShareChatEnvelope(createdShare, senderKind), note);

      let delivered: { readonly chatId: string; readonly inputId: string };
      try {
        delivered = await this.#bridge.deliverHandoffPrompt({
          createIfMissing: {
            roleId: targetRoleId,
            ...(targetDir === undefined ? {} : { directory: targetDir }),
            title: input.createTargetChat.title ?? `分享：${shareTitle}`
          },
          prompt,
          ...(input.operationId === undefined ? {} : { operationId: input.operationId })
        });
      } catch (error) {
        try {
          this.#store.deleteShare(createdShare.shareId);
        } catch {
          // Best-effort cleanup of pre-persisted share on failed delivery.
        }
        throw error;
      }

      const share = this.#store.updateShareTargetChat(createdShare.shareId, delivered.chatId);
      this.#emitMutated({ projectKey });
      return {
        share,
        targetChatId: delivered.chatId,
        deliveredChatId: delivered.chatId,
        deliveredInputId: delivered.inputId
      };
    } else {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Sharing to targetKind 'chat' requires 'targetChatId' or 'createTargetChat'."
      );
    }

    // Persist share before delivering/staging to existing chat so the receiving agent immediately finds shareId;
    // roll back if delivery fails so no orphaned share remains.
    const share = this.#store.createShare({
      projectKey,
      ...(defaultDisplayName === undefined ? {} : { defaultDisplayName }),
      taskId: null,
      targetKind: 'chat',
      targetChatId: resolvedTargetChatId,
      sourceChatId: input.sourceChatId,
      sourceTitle: source.title,
      mode: input.mode,
      title: shareTitle,
      summaryMarkdown,
      selectedTurns,
      snapshotTurnCount: cleanTurns.length,
      searchable,
      ...(searchable ? { indexedTurns: cleanTurns } : {}),
      createdBy,
      nowIso
    });

    const envelope = buildShareChatEnvelope(share, senderKind);
    if (deliveryMode === 'stage_draft') {
      this.#emitMutated({ projectKey });
      return {
        share,
        ...(resolvedTargetChatId !== null ? { targetChatId: resolvedTargetChatId } : {}),
        stagedEnvelopeMarkdown: envelope
      };
    }

    let delivered: { readonly chatId: string; readonly inputId: string };
    try {
      delivered = await this.#bridge.deliverHandoffPrompt({
        targetChatId: resolvedTargetChatId,
        prompt: appendShareNote(envelope, note),
        ...(input.operationId === undefined ? {} : { operationId: input.operationId })
      });
    } catch (error) {
      try {
        this.#store.deleteShare(share.shareId);
      } catch {
        // Best-effort cleanup on failed delivery.
      }
      throw error;
    }

    this.#emitMutated({ projectKey });
    return {
      share,
      targetChatId: delivered.chatId,
      deliveredChatId: delivered.chatId,
      deliveredInputId: delivered.inputId
    };
  }

  async getConversationShare(shareId: string, caller: TaskSpaceCaller): Promise<TaskShare> {
    const share = this.#store.getShare(shareId);
    if (share === undefined) {
      throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
    }
    this.#assertShareReadScope(share, caller);
    if (share.revokedAt !== null) {
      throw new TaskSpaceError(
        410,
        'share_revoked',
        'This conversation share has been revoked.'
      );
    }
    return share;
  }

  async revokeConversationShare(shareId: string, caller: TaskSpaceCaller): Promise<TaskShare> {
    this.#assertCanMutate(caller);
    const existing = this.#store.getShare(shareId);
    if (existing === undefined) {
      throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
    }
    if (caller.mode === 'agent_session') {
      const isSource = caller.chatId !== undefined && existing.sourceChatId === caller.chatId;
      const isSameProject =
        existing.projectKey !== null &&
        caller.projectKey !== undefined &&
        caller.projectKey !== null &&
        existing.projectKey === caller.projectKey;
      if (!isSource && !isSameProject) {
        throw new TaskSpaceError(
          403,
          'share_access_denied',
          'Caller is not authorized to revoke this conversation share.'
        );
      }
    }

    const updated = this.#store.revokeShare(shareId, this.#now());
    this.#emitMutated({
      projectKey: updated.projectKey,
      ...(updated.taskId === null ? {} : { taskId: updated.taskId })
    });
    return updated;
  }

  async searchSharedConversation(
    shareId: string,
    query: string,
    limit: number | undefined,
    caller: TaskSpaceCaller
  ): Promise<SearchSharedConversationResult> {
    const share = this.#store.getShare(shareId);
    if (share === undefined) {
      throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
    }
    this.#assertShareSearchReadAccess(share, caller);

    const trimmedQuery = query.trim();
    if (trimmedQuery === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'q' search query must be non-empty.");
    }
    const hits = this.#retriever.searchTurns(share.shareId, trimmedQuery, limit ?? 5);
    return {
      shareId: share.shareId,
      query: trimmedQuery,
      totalHits: hits.length,
      hits
    };
  }

  async readSharedConversationTurns(
    shareId: string,
    turnIndex: number,
    window: number | undefined,
    caller: TaskSpaceCaller
  ): Promise<ReadSharedTurnsResult> {
    const share = this.#store.getShare(shareId);
    if (share === undefined) {
      throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
    }
    this.#assertShareSearchReadAccess(share, caller);

    const effectiveWindow =
      window === undefined
        ? 1
        : Math.max(0, Math.min(TASK_SPACE_LIMITS.maxWindowRadius, Math.trunc(window)));
    const turns = this.#retriever.readTurnWindow(share.shareId, turnIndex, effectiveWindow);
    return {
      shareId: share.shareId,
      centerTurn: turnIndex,
      window: effectiveWindow,
      snapshotTurnCount: share.snapshotTurnCount,
      turns
    };
  }

  async resolveProjectKeyForDirectory(directory: string): Promise<string | null> {
    try {
      const identity = await this.#bridge.resolveProjectIdentity(directory);
      return identity.projectKey;
    } catch {
      return null;
    }
  }

  async renderProjectConventionsBlock(
    workspaceDir: string,
    options?: { readonly demandId?: string; readonly includeDefaultAutonomy?: boolean }
  ): Promise<string | null> {
    let identity: ProjectIdentity;
    try {
      identity = await this.#bridge.resolveProjectIdentity(workspaceDir);
    } catch {
      return null;
    }
    const space = this.#store.getSpace(identity.projectKey);
    if (space === undefined) return null;
    return this.#renderConventionsWithDemand(space, identity.branch, workspaceDir, {
      ...(options?.demandId === undefined ? {} : { demandId: options.demandId }),
      includeDefaultAutonomy: options?.includeDefaultAutonomy ?? true
    });
  }

  #renderConventionsWithDemand(
    space: ProjectTaskSpaceWithOverview,
    currentBranch: string | null,
    workspaceDir: string | undefined,
    options: { readonly demandId?: string; readonly includeDefaultAutonomy: boolean }
  ): string | null {
    const activeDemands = this.#store.listDemandsByProject(space.projectKey, {
      includeArchived: false
    });
    let matchedDemand: DemandRecord | undefined;
    if (options.demandId !== undefined) {
      const explicit = activeDemands.find((d) => d.demandId === options.demandId);
      if (explicit !== undefined) matchedDemand = explicit;
    } else if (
      currentBranch !== null &&
      !isBaseLikeBranch(currentBranch, space.conventions.baseBranch)
    ) {
      matchedDemand = activeDemands.find((d) => d.branches.includes(currentBranch));
      if (matchedDemand === undefined) {
        const activeTasks = this.#store.listTasksByProject(space.projectKey, {
          includeArchived: false
        });
        const boundTask = activeTasks.find(
          (t) =>
            t.demandId !== null &&
            (t.branch === currentBranch ||
              (workspaceDir !== undefined && t.worktreePath === workspaceDir))
        );
        if (boundTask?.demandId !== null && boundTask?.demandId !== undefined) {
          matchedDemand = activeDemands.find((d) => d.demandId === boundTask.demandId);
        }
      }
    }

    const isolatedList: ProjectWorkstreamRecord[] = space.projectOverview.workstreams.filter(
      (w) => w.isolatedExperiment
    );
    const seenIsolatedKeys = new Set(isolatedList.map((w) => w.key));
    for (const d of activeDemands) {
      if (!d.isolatedExperiment) continue;
      for (const br of d.branches) {
        const key = `branch:${br}`;
        if (seenIsolatedKeys.has(key)) continue;
        seenIsolatedKeys.add(key);
        isolatedList.push({
          key,
          branch: br,
          subtopic: null,
          title: d.title,
          gateState: 'active',
          isolatedExperiment: true,
          planSummary: '',
          mergeSummary: '',
          updatedAt: d.updatedAt,
          archivedAt: null
        });
      }
    }

    const effectiveConventions: ProjectConventionsWithAutonomy =
      matchedDemand?.autonomyModeOverride != null
        ? { ...space.conventions, autonomyMode: matchedDemand.autonomyModeOverride }
        : space.conventions;

    const baseBlock = formatProjectConventionsBlock(effectiveConventions, {
      isolatedWorkstreams: isolatedList,
      currentBranch,
      includeDefaultAutonomy: options.includeDefaultAutonomy
    });
    const summary = space.projectOverview.summary.trim();
    if (baseBlock === null && summary === '' && matchedDemand === undefined) {
      return null;
    }

    // NEVER inject space.blackboardMarkdown here: strictly isolated by Demand!
    const sections: string[] = [];
    if (baseBlock !== null) {
      sections.push(baseBlock);
    }
    if (summary !== '') {
      sections.push(
        `## Project Overview\n${truncateText(summary, DEMAND_LIMITS.preambleSummaryMaxChars)}`
      );
    }
    if (matchedDemand !== undefined) {
      const demandLines: string[] = [
        `## Current Demand (${matchedDemand.demandId}: ${matchedDemand.title})`
      ];
      if (matchedDemand.isolatedExperiment) {
        demandLines.push(
          '- Isolated Experiment: true — NEVER auto-merge or auto-archive this demand.'
        );
      }
      if (matchedDemand.allowPaths.length > 0) {
        demandLines.push(`- Allowed Paths: ${matchedDemand.allowPaths.join(', ')}`);
      }
      if (matchedDemand.briefMarkdown.trim() !== '') {
        demandLines.push(
          '',
          truncateText(matchedDemand.briefMarkdown.trim(), DEMAND_LIMITS.preambleBriefMaxChars)
        );
      }
      sections.push(demandLines.join('\n'));
    }
    return sections.join('\n\n');
  }

  async prepareTaskForDispatch(input: {
    readonly taskId: string;
    readonly demandId?: string;
    readonly candidateWorkspaceDir?: string;
    readonly caller: TaskSpaceCaller;
  }): Promise<{
    readonly task: TaskItem;
    readonly space: ProjectTaskSpace;
    readonly conventionsBlock: string | null;
  }> {
    this.#assertCanMutate(input.caller);
    const task = this.#requireTaskInScope(input.taskId, input.caller);
    if (task.archivedAt !== null) {
      throw new TaskSpaceError(409, 'task_archived', `Task '${task.taskId}' is archived.`);
    }
    let candidateBranch: string | null = null;
    if (input.candidateWorkspaceDir !== undefined) {
      const wtId = await this.#bridge.resolveProjectIdentity(input.candidateWorkspaceDir);
      if (wtId.projectKey !== task.projectKey) {
        throw new TaskSpaceError(
          403,
          'task_project_forbidden',
          'Dispatch workspace directory must belong to the same project repository as the task.'
        );
      }
      candidateBranch = wtId.branch;
    }
    const space =
      this.#store.getSpace(task.projectKey) ??
      defaultProjectSpace(
        task.projectKey,
        path.basename(task.projectKey) || task.projectKey,
        task.createdAt
      );
    const effectiveDemandId = input.demandId ?? task.demandId ?? undefined;
    return {
      task,
      space,
      conventionsBlock: this.#renderConventionsWithDemand(
        space,
        candidateBranch ?? task.branch,
        input.candidateWorkspaceDir,
        {
          ...(effectiveDemandId === undefined ? {} : { demandId: effectiveDemandId }),
          includeDefaultAutonomy: false
        }
      )
    };
  }

  async assertWorkspaceMatchesTask(
    taskId: string,
    workspaceDir: string,
    caller: TaskSpaceCaller
  ): Promise<void> {
    const task = this.#requireTaskInScope(taskId, caller);
    const wtId = await this.#bridge.resolveProjectIdentity(workspaceDir);
    if (wtId.projectKey !== task.projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        'Dispatch worktree directory must belong to the same project repository as the task.'
      );
    }
  }

  async bindDispatchToTask(input: {
    readonly taskId: string;
    readonly dispatchId: string;
    readonly workerRoleId: string;
    readonly workerChatId: string;
    readonly fromChatId: string | null;
    readonly worktreePath: string;
    readonly branch: string | null;
    readonly subtopic: string | null;
    readonly title: string;
    readonly caller: TaskSpaceCaller;
  }): Promise<TaskItemView> {
    const task = this.#requireTaskInScope(input.taskId, input.caller);
    const fromActor = this.#callerActorLabel(input.caller);
    const kind = input.caller.mode === 'agent_session' ? 'role_relay' : 'assign_role';
    const committed = this.#store.commitHandoff({
      taskId: task.taskId,
      kind,
      fromActor,
      toRoleId: input.workerRoleId,
      fromChatId: input.fromChatId,
      toChatId: input.workerChatId,
      worktreePath: input.worktreePath,
      branch: input.branch,
      note: input.title,
      shareId: null,
      taskUpdates: {
        status: 'in_progress',
        needsMeReason: null,
        ownerRoleId: input.workerRoleId,
        activeChatId: input.workerChatId,
        activeDispatchId: input.dispatchId,
        worktreePath: input.worktreePath,
        branch: input.branch,
        ...(input.subtopic !== null ? { subtopic: input.subtopic } : {})
      },
      nowIso: this.#now()
    });
    if (committed.task.demandId !== null && input.branch !== null) {
      this.#store.appendBranchToDemand(committed.task.demandId, input.branch, this.#now());
    }
    this.#emitMutated({
      projectKey: committed.task.projectKey,
      taskId: committed.task.taskId,
      revision: committed.task.revision
    });
    const [projected] = await this.#projectTaskViews([committed.task]);
    return projected!;
  }

  async syncFromDispatchEvent(event: TaskDispatchLifecycleEvent): Promise<void> {
    const task = this.#store.findTaskByActiveDispatchId(event.dispatchId);
    if (task === undefined) return;

    if (event.kind === 'done') {
      let commitSha: string | null = null;
      if (this.#bridge.inspectWorktreeHead !== undefined) {
        commitSha = await this.#bridge.inspectWorktreeHead(event.worktreePath).catch(() => null);
      }
      const nextProgress =
        event.summary !== null && event.summary.trim() !== ''
          ? truncateUtf8Bytes(event.summary.trim(), TASK_SPACE_LIMITS.maxProgressSummaryBytes)
          : undefined;
      try {
        const updated = this.#store.updateTask(
          task.taskId,
          {
            ...(nextProgress === undefined ? {} : { progressSummary: nextProgress }),
            ...(commitSha === null ? {} : { commitSha }),
            ...(event.branch !== null && task.branch === null ? { branch: event.branch } : {})
          },
          undefined,
          this.#now()
        );
        this.#emitMutated({
          projectKey: updated.projectKey,
          taskId: updated.taskId,
          revision: updated.revision
        });
      } catch {
        this.#emitMutated({
          projectKey: task.projectKey,
          taskId: task.taskId,
          revision: task.revision
        });
      }
      return;
    }

    this.#emitMutated({
      projectKey: task.projectKey,
      taskId: task.taskId,
      revision: task.revision
    });
  }

  getPersistedSpace(projectKey: string): ProjectTaskSpaceWithOverview | undefined {
    return this.#store.getSpace(projectKey);
  }

  assertRoleAllowedForDispatch(input: {
    readonly projectKey: string;
    readonly roleId: string;
    readonly demandId?: string | null;
  }): void {
    const space = this.#store.getSpace(input.projectKey);
    if (space === undefined) return;
    this.#assertRoleAllowedInProjectPool(space, input.roleId, input.demandId ?? null);
  }

  requireDemandInScopeForCaller(demandId: string, caller: TaskSpaceCaller): DemandRecord {
    return this.#requireDemandInScope(demandId, caller);
  }

  attachBranchToDemand(demandId: string, branch: string): void {
    const updated = this.#store.appendBranchToDemand(demandId, branch, this.#now());
    if (updated !== undefined) {
      this.#emitMutated({
        projectKey: updated.projectKey,
        demandId: updated.demandId,
        revision: updated.revision
      });
    }
  }

  async validateEphemeralRoleTarget(
    projectKey: string | null,
    demandId: string
  ): Promise<DemandRecord> {
    const trimmed = demandId.trim();
    if (trimmed === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'ephemeralDemandId' cannot be empty.");
    }
    const demand = this.#store.getDemand(trimmed);
    if (demand === undefined) {
      throw new TaskSpaceError(404, 'demand_not_found', `Demand '${trimmed}' was not found.`);
    }
    if (projectKey !== null && demand.projectKey !== projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        `Demand '${trimmed}' belongs to a different project.`
      );
    }
    if (demand.status === 'archived') {
      throw new TaskSpaceError(
        409,
        'demand_archived',
        `Demand '${trimmed}' is archived and cannot accept new ephemeral roles.`
      );
    }
    const archivedIds = await this.#resolveArchivedRoleIdSet(demand.ephemeralRoleIds);
    const activeCount = demand.ephemeralRoleIds.filter((id) => !archivedIds.has(id)).length;
    if (activeCount >= DEMAND_LIMITS.maxEphemeralRolesPerDemand) {
      throw new TaskSpaceError(
        409,
        'ephemeral_role_quota_exceeded',
        `Demand '${trimmed}' already has ${activeCount} active ephemeral role(s) (max ${DEMAND_LIMITS.maxEphemeralRolesPerDemand}).`
      );
    }
    return demand;
  }

  async registerEphemeralRole(demandId: string, roleId: string): Promise<DemandRecord> {
    const existing = this.#store.getDemand(demandId);
    if (existing === undefined) {
      throw new TaskSpaceError(404, 'demand_not_found', `Demand '${demandId}' was not found.`);
    }
    const archivedIds = await this.#resolveArchivedRoleIdSet(existing.ephemeralRoleIds);
    const updated = this.#store.registerEphemeralRoleOnDemand(
      demandId,
      roleId,
      archivedIds,
      DEMAND_LIMITS.maxEphemeralRolesPerDemand,
      this.#now()
    );
    this.#emitMutated({
      projectKey: updated.projectKey,
      demandId: updated.demandId,
      revision: updated.revision
    });
    return updated;
  }

  async listDemands(
    projectInput: string | undefined,
    caller: TaskSpaceCaller
  ): Promise<readonly DemandView[]> {
    const identity = await this.#resolveProjectForRequest(projectInput, caller);
    const nowIso = this.#now();
    let persistedSpace = this.#store.getSpace(identity.projectKey);
    if (persistedSpace !== undefined) {
      const migration = this.#store.migrateLegacyWorkstreamsToDemandsIfNeeded(
        identity.projectKey,
        nowIso
      );
      if (migration.blackboardCleared) {
        persistedSpace = this.#store.getSpace(identity.projectKey);
      }
    }
    const space =
      persistedSpace ?? defaultProjectSpace(identity.projectKey, identity.displayName, nowIso);
    const rawDemands = this.#store.listDemandsByProject(identity.projectKey, {
      includeArchived: true
    });
    if (rawDemands.length === 0) return [];
    const allRawTasks = this.#store.listTasksByProject(identity.projectKey, {
      includeArchived: true
    });
    const extraTaskChatIds = [
      ...new Set(
        allRawTasks.map((t) => t.activeChatId).filter((id): id is string => id !== null)
      )
    ];
    const [projectedTasks, allRoles, activities] = await Promise.all([
      this.#projectTaskViews(allRawTasks),
      this.#loadAllRolesMap(rawDemands, allRawTasks, space),
      this.#bridge.listProjectActivity !== undefined
        ? this.#bridge
            .listProjectActivity(identity.projectKey, extraTaskChatIds)
            .catch(() => [] as readonly TaskBridgeChatActivity[])
        : Promise.resolve([] as readonly TaskBridgeChatActivity[])
    ]);
    return this.#projectDemandsAndPool(space, rawDemands, projectedTasks, allRoles, activities)
      .demands;
  }

  async getDemandDetail(demandId: string, caller: TaskSpaceCaller): Promise<DemandDetailView> {
    const demand = this.#requireDemandInScope(demandId, caller);
    const space =
      this.#store.getSpace(demand.projectKey) ??
      defaultProjectSpace(
        demand.projectKey,
        path.basename(demand.projectKey) || demand.projectKey,
        demand.createdAt
      );
    const allRawTasks = this.#store.listTasksByProject(demand.projectKey, {
      includeArchived: true
    });
    const boundRawTasks = allRawTasks.filter(
      (t) => t.demandId === demand.demandId && (demand.status === 'archived' || t.archivedAt === null)
    );
    const extraTaskChatIds = [
      ...new Set(
        boundRawTasks.map((t) => t.activeChatId).filter((id): id is string => id !== null)
      )
    ];
    const [projectedTasks, allRoles, activities] = await Promise.all([
      this.#projectTaskViews(boundRawTasks),
      this.#loadAllRolesMap([demand], boundRawTasks, space),
      this.#bridge.listProjectActivity !== undefined
        ? this.#bridge
            .listProjectActivity(demand.projectKey, extraTaskChatIds)
            .catch(() => [] as readonly TaskBridgeChatActivity[])
        : Promise.resolve([] as readonly TaskBridgeChatActivity[])
    ]);
    const { demands } = this.#projectDemandsAndPool(
      space,
      [demand],
      projectedTasks,
      allRoles,
      activities
    );
    const shares = this.#store.listSharesByTaskIds(projectedTasks.map((t) => t.taskId));
    return {
      demand: demands[0]!,
      tasks: projectedTasks,
      shares
    };
  }

  async createDemand(input: CreateDemandInput, caller: TaskSpaceCaller): Promise<DemandView> {
    this.#assertCanMutate(caller);
    const identity = await this.#resolveProjectForRequest(input.project, caller);

    if (/[\r\n]/.test(input.title)) {
      throw new TaskSpaceError(400, 'invalid_request', "'title' must be a single line.");
    }
    const title = assertCleanBoundedText(
      input.title,
      'title',
      DEMAND_LIMITS.maxTitleChars * 4,
      { maxChars: DEMAND_LIMITS.maxTitleChars }
    ).trim();

    const status: DemandStatus = input.status ?? 'active';
    if (!CREATE_DEMAND_STATUSES.has(status)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid initial demand status '${String(status)}'. Expected one of: inbox, active, awaiting_plan.`
      );
    }

    const briefMarkdown =
      input.briefMarkdown === undefined
        ? ''
        : assertCleanBoundedText(input.briefMarkdown, 'briefMarkdown', DEMAND_LIMITS.maxBriefBytes, {
            allowEmpty: true
          });

    const nextStepText =
      input.nextStepText === undefined
        ? ''
        : assertCleanBoundedText(
            input.nextStepText,
            'nextStepText',
            DEMAND_LIMITS.maxNextStepChars * 4,
            { allowEmpty: true, maxChars: DEMAND_LIMITS.maxNextStepChars }
          ).trim();

    let nextStepOwner: DemandNextStepOwner;
    if (input.nextStepOwner !== undefined) {
      if (!isDemandNextStepOwner(input.nextStepOwner)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid nextStepOwner '${String(input.nextStepOwner)}'.`
        );
      }
      nextStepOwner = input.nextStepOwner;
    } else if (status === 'awaiting_plan') {
      nextStepOwner = 'human';
    } else if (status === 'active' && input.dispatchToManager === true) {
      nextStepOwner = 'manager';
    } else {
      nextStepOwner = 'none';
    }

    const leadRoleId =
      input.leadRoleId !== undefined && input.leadRoleId !== null
        ? await this.#resolveActiveRoleId(input.leadRoleId)
        : null;
    const branches =
      input.branches === undefined ? [] : validateDemandBranches(input.branches, 'branches');
    const allowPaths =
      input.allowPaths === undefined
        ? []
        : validateDemandAllowPaths(input.allowPaths, 'allowPaths');
    const isolatedExperiment = input.isolatedExperiment === true;

    let autonomyModeOverride: AutonomyMode | null = null;
    if (input.autonomyModeOverride !== undefined && input.autonomyModeOverride !== null) {
      if (!isAutonomyMode(input.autonomyModeOverride)) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Invalid autonomyModeOverride '${String(input.autonomyModeOverride)}'.`
        );
      }
      if (caller.mode === 'agent_session') {
        throw new TaskSpaceError(
          403,
          'human_approval_required',
          'Only the local owner may set demand autonomyModeOverride.'
        );
      }
      autonomyModeOverride = input.autonomyModeOverride;
    }

    const proposedRoles =
      input.proposedRoles === undefined
        ? []
        : validateProposedRoles(input.proposedRoles, 'proposedRoles');

    const existingSpace = this.#store.getSpace(identity.projectKey);
    if (
      input.dispatchToManager === true &&
      !existingSpace?.managerRoleId &&
      !existingSpace?.managerChatId
    ) {
      throw new TaskSpaceError(
        400,
        'manager_not_configured',
        `Project '${identity.displayName}' does not have a default Manager role configured.`
      );
    }

    const nowIso = this.#now();
    const { space, demand } = this.#store.createDemand({
      projectKey: identity.projectKey,
      defaultDisplayName: identity.displayName,
      title,
      status,
      nextStepText,
      nextStepOwner,
      briefMarkdown,
      leadRoleId,
      branches,
      allowPaths,
      isolatedExperiment,
      autonomyModeOverride,
      proposedRoles,
      nowIso
    });

    if (input.dispatchToManager === true) {
      const prompt = buildNewDemandManagerPrompt(demand, space);
      try {
        await this.#bridge.deliverHandoffPrompt({
          ...(space.managerChatId !== null ? { targetChatId: space.managerChatId } : {}),
          ...(space.managerRoleId !== null
            ? {
                createIfMissing: {
                  roleId: space.managerRoleId,
                  directory: identity.projectKey,
                  title: `[Manager] ${space.displayName}`,
                  topic: space.displayName
                }
              }
            : {}),
          prompt,
          ...(input.operationId === undefined ? {} : { operationId: `dmd-wake:${input.operationId}` })
        });
      } catch (error) {
        try {
          this.#store.deleteDemand(demand.demandId);
        } catch {
          // Best-effort rollback on failed initial Manager dispatch.
        }
        throw error;
      }
    }

    this.#emitMutated({
      projectKey: demand.projectKey,
      demandId: demand.demandId,
      revision: demand.revision
    });
    return this.#projectSingleDemand(demand.demandId);
  }

  async updateDemand(
    demandId: string,
    input: UpdateDemandInput,
    caller: TaskSpaceCaller
  ): Promise<DemandView> {
    this.#assertCanMutate(caller);
    const existing = this.#requireDemandInScope(demandId, caller);

    if (input.briefMarkdown !== undefined && input.appendBriefMarkdown !== undefined) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "Provide either 'briefMarkdown' or 'appendBriefMarkdown', not both."
      );
    }

    let title: string | undefined;
    if (input.title !== undefined) {
      if (/[\r\n]/.test(input.title)) {
        throw new TaskSpaceError(400, 'invalid_request', "'title' must be a single line.");
      }
      title = assertCleanBoundedText(
        input.title,
        'title',
        DEMAND_LIMITS.maxTitleChars * 4,
        { maxChars: DEMAND_LIMITS.maxTitleChars }
      ).trim();
    }

    if (input.status !== undefined && !isDemandStatus(input.status)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid demand status '${String(input.status)}'.`
      );
    }

    let briefMarkdown: string | undefined;
    if (input.briefMarkdown !== undefined) {
      briefMarkdown = assertCleanBoundedText(
        input.briefMarkdown,
        'briefMarkdown',
        DEMAND_LIMITS.maxBriefBytes,
        { allowEmpty: true }
      );
    }
    let appendBriefMarkdown: string | undefined;
    if (input.appendBriefMarkdown !== undefined) {
      appendBriefMarkdown = assertCleanBoundedText(
        input.appendBriefMarkdown,
        'appendBriefMarkdown',
        DEMAND_LIMITS.maxBriefBytes
      );
    }

    const planSummary =
      input.planSummary === undefined
        ? undefined
        : assertCleanBoundedText(input.planSummary, 'planSummary', DEMAND_LIMITS.maxSummaryBytes, {
            allowEmpty: true
          });
    const mergeSummary =
      input.mergeSummary === undefined
        ? undefined
        : assertCleanBoundedText(
            input.mergeSummary,
            'mergeSummary',
            DEMAND_LIMITS.maxSummaryBytes,
            { allowEmpty: true }
          );

    const nextStepText =
      input.nextStepText === undefined
        ? undefined
        : assertCleanBoundedText(
            input.nextStepText,
            'nextStepText',
            DEMAND_LIMITS.maxNextStepChars * 4,
            { allowEmpty: true, maxChars: DEMAND_LIMITS.maxNextStepChars }
          ).trim();
    if (input.nextStepOwner !== undefined && !isDemandNextStepOwner(input.nextStepOwner)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid nextStepOwner '${String(input.nextStepOwner)}'.`
      );
    }

    let leadRoleId: string | null | undefined;
    if (input.leadRoleId !== undefined) {
      leadRoleId =
        input.leadRoleId === null ? null : await this.#resolveActiveRoleId(input.leadRoleId);
    }

    const branches =
      input.branches === undefined ? undefined : validateDemandBranches(input.branches, 'branches');
    const allowPaths =
      input.allowPaths === undefined
        ? undefined
        : validateDemandAllowPaths(input.allowPaths, 'allowPaths');

    if (
      input.autonomyModeOverride !== undefined &&
      input.autonomyModeOverride !== null &&
      !isAutonomyMode(input.autonomyModeOverride)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid autonomyModeOverride '${String(input.autonomyModeOverride)}'.`
      );
    }

    const proposedRoles =
      input.proposedRoles === undefined
        ? undefined
        : validateProposedRoles(input.proposedRoles, 'proposedRoles');
    const mergeCommitSha = normalizeOptionalCommitSha(input.mergeCommitSha);

    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'expectedRevision' must be a positive integer."
      );
    }

    const space = this.#store.getSpace(existing.projectKey);
    if (caller.mode === 'agent_session') {
      if (
        isPendingDemandGate(existing.status) &&
        input.status !== undefined &&
        input.status !== existing.status
      ) {
        throw new TaskSpaceError(
          403,
          'human_approval_required',
          `Pending human approval gate '${existing.status}' requires human (local_owner) confirmation.`
        );
      }
      if (existing.isolatedExperiment && input.isolatedExperiment === false) {
        throw new TaskSpaceError(
          403,
          'branch_isolated_experiment',
          'Only the local owner may lift isolatedExperiment protection on a demand.'
        );
      }
      if (
        input.autonomyModeOverride !== undefined &&
        input.autonomyModeOverride !== existing.autonomyModeOverride
      ) {
        throw new TaskSpaceError(
          403,
          'human_approval_required',
          'Only the local owner may change demand autonomyModeOverride.'
        );
      }
      if (input.status === 'archived' && existing.status !== 'archived') {
        if (existing.isolatedExperiment || input.isolatedExperiment === true) {
          throw new TaskSpaceError(
            403,
            'branch_isolated_experiment',
            'Demand is marked isolatedExperiment and cannot be archived by an agent session.'
          );
        }
        const effectiveAutonomy =
          existing.autonomyModeOverride ??
          space?.conventions.autonomyMode ??
          DEFAULT_AUTONOMY_MODE;
        if (effectiveAutonomy !== 'full_local_auto') {
          throw new TaskSpaceError(
            403,
            'merge_approval_required',
            'Current autonomy mode requires human approval before archiving; call request_merge first.'
          );
        }
      }
    }

    const updated = this.#store.updateDemand(
      existing.demandId,
      {
        ...(title === undefined ? {} : { title }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(briefMarkdown === undefined ? {} : { briefMarkdown }),
        ...(appendBriefMarkdown === undefined ? {} : { appendBriefMarkdown }),
        ...(planSummary === undefined ? {} : { planSummary }),
        ...(mergeSummary === undefined ? {} : { mergeSummary }),
        ...(nextStepText === undefined ? {} : { nextStepText }),
        ...(input.nextStepOwner === undefined ? {} : { nextStepOwner: input.nextStepOwner }),
        ...(leadRoleId === undefined ? {} : { leadRoleId }),
        ...(branches === undefined ? {} : { branches }),
        ...(allowPaths === undefined ? {} : { allowPaths }),
        ...(input.isolatedExperiment === undefined
          ? {}
          : { isolatedExperiment: input.isolatedExperiment }),
        ...(input.autonomyModeOverride === undefined
          ? {}
          : { autonomyModeOverride: input.autonomyModeOverride }),
        ...(proposedRoles === undefined ? {} : { proposedRoles }),
        ...(mergeCommitSha === undefined ? {} : { mergeCommitSha })
      },
      input.expectedRevision,
      this.#now()
    );

    if (
      updated.status === 'archived' &&
      existing.status !== 'archived' &&
      updated.ephemeralRoleIds.length > 0
    ) {
      await this.#bridge.archiveEphemeralRoles?.(updated.ephemeralRoleIds);
    }

    this.#emitMutated({
      projectKey: updated.projectKey,
      demandId: updated.demandId,
      revision: updated.revision
    });
    return this.#projectSingleDemand(updated.demandId);
  }

  async applyDemandGate(
    demandId: string,
    input: DemandGateInput,
    caller: TaskSpaceCaller,
    hooks?: {
      readonly createProposedRole?: (spec: ProposedRoleSpec) => Promise<TaskResolvedRole>;
    }
  ): Promise<DemandGateResult> {
    this.#assertCanMutate(caller);
    if (!isDemandGateAction(input.action)) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `Invalid demand gate action '${String(input.action)}'.`
      );
    }
    const existing = this.#requireDemandInScope(demandId, caller);

    if (
      input.expectedRevision !== undefined &&
      (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1)
    ) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'expectedRevision' must be a positive integer."
      );
    }
    if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
      throw new TaskSpaceError(
        409,
        'revision_conflict',
        `Expected demand revision ${input.expectedRevision}, but current revision is ${existing.revision}.`
      );
    }

    const readOptionalSummary = (raw: string | undefined, field: string): string | undefined =>
      raw === undefined
        ? undefined
        : assertCleanBoundedText(raw, field, DEMAND_LIMITS.maxSummaryBytes, { allowEmpty: true });

    const summary = readOptionalSummary(input.summary, 'summary');
    const note = readOptionalSummary(input.note, 'note');
    const planSummaryArg = readOptionalSummary(input.planSummary, 'planSummary') ?? summary;
    const mergeSummaryArg = readOptionalSummary(input.mergeSummary, 'mergeSummary') ?? summary;
    const mergeCommitSha = normalizeOptionalCommitSha(input.mergeCommitSha);
    const nextStepText =
      input.nextStepText === undefined
        ? undefined
        : assertCleanBoundedText(
            input.nextStepText,
            'nextStepText',
            DEMAND_LIMITS.maxNextStepChars * 4,
            { allowEmpty: true, maxChars: DEMAND_LIMITS.maxNextStepChars }
          ).trim();
    const incomingProposedRoles =
      input.proposedRoles === undefined
        ? undefined
        : validateProposedRoles(input.proposedRoles, 'proposedRoles');

    if (input.action === 'set_isolated' && typeof input.isolatedExperiment !== 'boolean') {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        "'isolatedExperiment' boolean is required for action 'set_isolated'."
      );
    }

    if (
      (input.action === 'approve_plan' || input.action === 'approve_merge') &&
      caller.mode !== 'local_owner'
    ) {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        `Action '${input.action}' requires human (local_owner) approval.`
      );
    }

    const nowIso = this.#now();
    let space =
      this.#store.getSpace(existing.projectKey) ??
      defaultProjectSpace(
        existing.projectKey,
        path.basename(existing.projectKey) || existing.projectKey,
        nowIso
      );

    let nextStatus = existing.status;
    let nextOwner = existing.nextStepOwner;
    let nextPlanSummary = existing.planSummary;
    let nextMergeSummary = existing.mergeSummary;
    let nextIsolated = existing.isolatedExperiment;
    let nextProposedRoles = existing.proposedRoles;
    let nextArchivedAt = existing.archivedAt;
    let nextMergeCommitSha = existing.mergeCommitSha;
    let approvedSpecs: ProposedRoleSpec[] = [];

    switch (input.action) {
      case 'request_plan':
        nextStatus = 'awaiting_plan';
        nextOwner = 'human';
        nextArchivedAt = null;
        if (planSummaryArg !== undefined) nextPlanSummary = planSummaryArg.trim();
        if (incomingProposedRoles !== undefined) nextProposedRoles = incomingProposedRoles;
        break;
      case 'approve_plan': {
        if (input.approvedRoleDraftIds !== undefined && input.approvedRoleDraftIds.length > 0) {
          const byId = new Map(existing.proposedRoles.map((r) => [r.draftId, r]));
          const uniqueIds = [...new Set(input.approvedRoleDraftIds.map((id) => id.trim()))];
          for (const draftId of uniqueIds) {
            const found = byId.get(draftId);
            if (found === undefined) {
              throw new TaskSpaceError(
                400,
                'invalid_request',
                `Proposed role draftId '${draftId}' was not found on demand '${existing.demandId}'.`
              );
            }
            approvedSpecs.push(found);
          }
        }
        nextStatus = 'active';
        nextOwner = 'manager';
        nextArchivedAt = null;
        nextProposedRoles = [];
        if (planSummaryArg !== undefined) nextPlanSummary = planSummaryArg.trim();
        break;
      }
      case 'request_merge':
        nextStatus = 'awaiting_merge';
        nextOwner = 'human';
        nextArchivedAt = null;
        if (mergeSummaryArg !== undefined) nextMergeSummary = mergeSummaryArg.trim();
        if (mergeCommitSha !== undefined) nextMergeCommitSha = mergeCommitSha;
        break;
      case 'approve_merge':
        nextStatus = 'archived';
        nextOwner = 'none';
        nextArchivedAt = existing.archivedAt ?? nowIso;
        if (mergeSummaryArg !== undefined) nextMergeSummary = mergeSummaryArg.trim();
        if (mergeCommitSha !== undefined) nextMergeCommitSha = mergeCommitSha;
        break;
      case 'rework': {
        if (isPendingDemandGate(existing.status) && caller.mode !== 'local_owner') {
          throw new TaskSpaceError(
            403,
            'human_approval_required',
            `Pending human approval gate '${existing.status}' requires human (local_owner) confirmation.`
          );
        }
        nextStatus = 'active';
        nextOwner = 'manager';
        nextArchivedAt = null;
        const feedback = note ?? summary;
        if (feedback !== undefined && feedback.trim() !== '') {
          if (existing.status === 'awaiting_plan') {
            nextPlanSummary = appendWorkstreamNote(nextPlanSummary, '返工', feedback);
          } else {
            nextMergeSummary = appendWorkstreamNote(nextMergeSummary, '返工', feedback);
          }
        }
        break;
      }
      case 'set_isolated': {
        const target = input.isolatedExperiment!;
        if (caller.mode === 'agent_session' && existing.isolatedExperiment && !target) {
          throw new TaskSpaceError(
            403,
            'branch_isolated_experiment',
            'Only the local owner may lift isolatedExperiment protection on a demand.'
          );
        }
        nextIsolated = target;
        break;
      }
      case 'archive': {
        if (caller.mode === 'agent_session') {
          if (isPendingDemandGate(existing.status)) {
            throw new TaskSpaceError(
              403,
              'human_approval_required',
              `Pending human approval gate '${existing.status}' requires human (local_owner) confirmation.`
            );
          }
          if (existing.isolatedExperiment) {
            throw new TaskSpaceError(
              403,
              'branch_isolated_experiment',
              'Demand is marked isolatedExperiment and cannot be archived by an agent session.'
            );
          }
          const effectiveAutonomy =
            existing.autonomyModeOverride ?? space.conventions.autonomyMode;
          if (effectiveAutonomy !== 'full_local_auto' && existing.status !== 'archived') {
            throw new TaskSpaceError(
              403,
              'merge_approval_required',
              'Current autonomy mode requires human approval before archiving; call request_merge first.'
            );
          }
        }
        nextStatus = 'archived';
        nextOwner = 'none';
        nextArchivedAt = existing.archivedAt ?? nowIso;
        if (mergeSummaryArg !== undefined) nextMergeSummary = mergeSummaryArg.trim();
        break;
      }
      case 'reopen':
        nextStatus = 'active';
        nextOwner = 'manager';
        nextArchivedAt = null;
        if (summary !== undefined && summary.trim() !== '') {
          nextMergeSummary = appendWorkstreamNote(nextMergeSummary, '重新打开', summary);
        }
        break;
    }

    if (
      caller.mode === 'agent_session' &&
      isPendingDemandGate(existing.status) &&
      nextStatus !== existing.status
    ) {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        `Pending human approval gate '${existing.status}' requires human (local_owner) confirmation.`
      );
    }

    const createdRoles: TaskResolvedRole[] = [];
    if (input.action === 'approve_plan' && approvedSpecs.length > 0) {
      const creator = hooks?.createProposedRole ?? this.#bridge.createProposedRole;
      if (creator === undefined) {
        throw new TaskSpaceError(
          501,
          'not_supported',
          'Bridge does not support creating approved permanent roles.'
        );
      }
      try {
        for (const spec of approvedSpecs) {
          const created = await creator(spec);
          createdRoles.push(created);
        }
      } catch (error) {
        if (createdRoles.length > 0) {
          await this.#bridge
            .archiveEphemeralRoles?.(createdRoles.map((r) => r.roleId))
            .catch(() => undefined);
        }
        throw error;
      }
    }

    let updated: DemandRecord;
    try {
      updated = this.#store.updateDemand(
        existing.demandId,
        {
          status: nextStatus,
          nextStepOwner: nextOwner,
          ...(nextStepText === undefined ? {} : { nextStepText }),
          planSummary: nextPlanSummary,
          mergeSummary: nextMergeSummary,
          isolatedExperiment: nextIsolated,
          proposedRoles: nextProposedRoles,
          mergeCommitSha: nextMergeCommitSha,
          archivedAt: nextArchivedAt
        },
        existing.revision,
        nowIso
      );
    } catch (error) {
      if (createdRoles.length > 0) {
        await this.#bridge
          .archiveEphemeralRoles?.(createdRoles.map((r) => r.roleId))
          .catch(() => undefined);
      }
      throw error;
    }

    if (createdRoles.length > 0) {
      const latestSpace = this.#store.getSpace(space.projectKey) ?? space;
      const mergedAllowed = [
        ...new Set([...latestSpace.agentPool.allowedRoleIds, ...createdRoles.map((r) => r.roleId)])
      ];
      space = this.#store.updateSpace({
        projectKey: latestSpace.projectKey,
        defaultDisplayName: latestSpace.displayName,
        agentPool: { ...latestSpace.agentPool, allowedRoleIds: mergedAllowed },
        nowIso
      });
    }

    if (
      (input.action === 'approve_merge' || input.action === 'archive') &&
      existing.ephemeralRoleIds.length > 0
    ) {
      await this.#bridge.archiveEphemeralRoles?.(existing.ephemeralRoleIds);
    }

    if (input.action === 'approve_merge' && existing.branches.length > 0) {
      const otherActiveBranches = new Set<string>();
      for (const other of this.#store.listDemandsByProject(existing.projectKey, {
        includeArchived: false
      })) {
        if (other.demandId === existing.demandId) continue;
        for (const br of other.branches) otherActiveBranches.add(br);
      }
      for (const branch of existing.branches) {
        if (
          isBaseLikeBranch(branch, space.conventions.baseBranch) ||
          otherActiveBranches.has(branch)
        ) {
          continue;
        }
        await this.#bridge
          .releaseCleanBranchWorktree?.(existing.projectKey, branch)
          .catch(() => undefined);
      }
    }

    if (input.action === 'approve_plan' && space.managerChatId !== null) {
      const roleNote =
        createdRoles.length > 0
          ? `\n- Approved & created permanent roles: ${createdRoles.map((r) => `${r.name} (${r.roleId})`).join(', ')}`
          : '';
      const wakePrompt = `[DEMAND PLAN APPROVED · ${updated.demandId}] ${updated.title}${roleNote}\n\nProceed with execution scoped strictly to \`--demand ${updated.demandId}\`.`;
      await this.#bridge
        .deliverHandoffPrompt({
          targetChatId: space.managerChatId,
          prompt: wakePrompt,
          ...(input.operationId === undefined
            ? {}
            : { operationId: `dmd-approve:${input.operationId}` })
        })
        .catch(() => undefined);
    } else if (input.action === 'rework' && space.managerChatId !== null) {
      const feedback = (note ?? summary ?? '').trim();
      if (feedback !== '') {
        const wakePrompt = `[DEMAND REWORK · ${updated.demandId}] ${updated.title}\n\nFeedback:\n${feedback}\n\nKeep all updates scoped to \`--demand ${updated.demandId}\`.`;
        await this.#bridge
          .deliverHandoffPrompt({
            targetChatId: space.managerChatId,
            prompt: wakePrompt,
            ...(input.operationId === undefined
              ? {}
              : { operationId: `dmd-rework:${input.operationId}` })
          })
          .catch(() => undefined);
      }
    }

    this.#emitMutated({
      projectKey: updated.projectKey,
      demandId: updated.demandId,
      revision: updated.revision
    });
    const demandView = await this.#projectSingleDemand(updated.demandId);
    return {
      demand: demandView,
      space,
      ...(createdRoles.length > 0 ? { createdRoles } : {})
    };
  }

  async listGlobalEphemeralRoles(
    caller: TaskSpaceCaller
  ): Promise<{ readonly items: readonly GlobalEphemeralRoleItem[] }> {
    const allowedProjectKey =
      caller.mode === 'agent_session' ? (caller.projectKey ?? null) : undefined;
    if (caller.mode === 'agent_session' && allowedProjectKey === null) {
      return { items: [] };
    }
    const demands = this.#store
      .listDemandsWithEphemeralRoles()
      .filter((d) => allowedProjectKey === undefined || d.projectKey === allowedProjectKey);
    const allRoleIds = [...new Set(demands.flatMap((d) => d.ephemeralRoleIds))];
    const archivedIds = await this.#resolveArchivedRoleIdSet(allRoleIds);
    const items: GlobalEphemeralRoleItem[] = [];
    for (const d of demands) {
      for (const roleId of d.ephemeralRoleIds) {
        items.push({
          roleId,
          projectKey: d.projectKey,
          demandId: d.demandId,
          demandTitle: d.title,
          demandStatus: d.status,
          archived: archivedIds.has(roleId)
        });
      }
    }
    return { items };
  }

  async promoteEphemeralRole(
    input: { readonly roleId: string; readonly project?: string },
    caller: TaskSpaceCaller
  ): Promise<PromoteEphemeralRoleResult> {
    this.#assertCanMutate(caller);
    if (caller.mode !== 'local_owner') {
      throw new TaskSpaceError(
        403,
        'human_approval_required',
        'Only the local owner may promote an ephemeral demand role to permanent.'
      );
    }
    const roleId = input.roleId.trim();
    if (roleId === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'roleId' is required.");
    }
    let filterProjectKey: string | undefined;
    if (input.project !== undefined && input.project.trim() !== '') {
      const identity = await this.#bridge.resolveProjectIdentity(input.project.trim());
      filterProjectKey = identity.projectKey;
    }

    const matchedDemands = this.#store
      .listDemandsWithEphemeralRoles()
      .filter(
        (d) =>
          (filterProjectKey === undefined || d.projectKey === filterProjectKey) &&
          d.ephemeralRoleIds.includes(roleId)
      );
    if (matchedDemands.length === 0) {
      throw new TaskSpaceError(
        404,
        'ephemeral_role_not_found',
        `Role '${roleId}' is not registered as an ephemeral demand role.`
      );
    }

    if (this.#bridge.unarchiveRole !== undefined) {
      const exists = await this.#bridge.unarchiveRole(roleId);
      if (!exists) {
        throw new TaskSpaceError(404, 'role_not_found', `Role '${roleId}' was not found.`);
      }
    }

    const nowIso = this.#now();
    const demandIds: string[] = [];
    const projectKeySet = new Set<string>();
    for (const d of matchedDemands) {
      this.#store.removeEphemeralRoleFromDemand(d.demandId, roleId, nowIso);
      demandIds.push(d.demandId);
      projectKeySet.add(d.projectKey);
    }

    for (const projectKey of projectKeySet) {
      const space = this.#store.getSpace(projectKey);
      if (
        space !== undefined &&
        space.agentPool.mode === 'selected' &&
        !space.agentPool.allowedRoleIds.includes(roleId)
      ) {
        this.#store.updateSpace({
          projectKey,
          defaultDisplayName: space.displayName,
          agentPool: {
            ...space.agentPool,
            allowedRoleIds: [...space.agentPool.allowedRoleIds, roleId]
          },
          nowIso
        });
      }
      this.#emitMutated({ projectKey });
    }

    return {
      roleId,
      promoted: true,
      demandIds,
      projectKeys: [...projectKeySet]
    };
  }

  #assertRoleAllowedInProjectPool(
    space: ProjectTaskSpaceWithOverview,
    roleId: string,
    demandId: string | null | undefined
  ): void {
    if (space.agentPool.mode !== 'selected') return;
    if (roleId === space.managerRoleId) return;
    if (space.agentPool.allowedRoleIds.includes(roleId)) return;
    if (demandId) {
      const demand = this.#store.getDemand(demandId);
      if (
        demand !== undefined &&
        demand.projectKey === space.projectKey &&
        demand.ephemeralRoleIds.includes(roleId)
      ) {
        return;
      }
    }
    throw new TaskSpaceError(
      403,
      'role_not_in_project_pool',
      `Role '${roleId}' is not in the selected Project Agent Pool for '${space.displayName}'.`
    );
  }

  #requireDemandInScope(demandId: string, caller: TaskSpaceCaller): DemandRecord {
    const demand = this.#store.getDemand(demandId);
    if (demand === undefined) {
      throw new TaskSpaceError(404, 'demand_not_found', `Demand '${demandId}' was not found.`);
    }
    this.#assertProjectScope(caller, demand.projectKey);
    return demand;
  }

  #requireDemandInProject(demandId: string, projectKey: string): DemandRecord {
    const demand = this.#store.getDemand(demandId);
    if (demand === undefined) {
      throw new TaskSpaceError(404, 'demand_not_found', `Demand '${demandId}' was not found.`);
    }
    if (demand.projectKey !== projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        `Demand '${demandId}' belongs to a different project.`
      );
    }
    return demand;
  }

  async #resolveArchivedRoleIdSet(roleIds: readonly string[]): Promise<ReadonlySet<string>> {
    const unique = [...new Set(roleIds.filter((id) => id.trim() !== ''))];
    const archived = new Set<string>();
    if (unique.length === 0) return archived;
    if (this.#bridge.listAllRoles !== undefined) {
      const all = await this.#bridge.listAllRoles().catch(() => undefined);
      if (all !== undefined) {
        const byId = new Map(all.map((r) => [r.roleId, r]));
        for (const id of unique) {
          const found = byId.get(id);
          if (found === undefined || found.archived) archived.add(id);
        }
        return archived;
      }
    }
    if (this.#bridge.resolveRole !== undefined) {
      await Promise.all(
        unique.map(async (id) => {
          const found = await this.#bridge.resolveRole!(id).catch(() => null);
          if (found === null || found.archived) archived.add(id);
        })
      );
    }
    return archived;
  }

  async #loadAllRolesMap(
    demands: readonly DemandRecord[],
    tasks: readonly TaskItem[],
    space: ProjectTaskSpaceWithOverview
  ): Promise<ReadonlyMap<string, TaskResolvedRole>> {
    if (this.#bridge.listAllRoles !== undefined) {
      const all = await this.#bridge.listAllRoles().catch(() => undefined);
      if (all !== undefined) {
        return new Map(all.map((r) => [r.roleId, r]));
      }
    }
    const referenced = new Set<string>();
    if (space.managerRoleId) referenced.add(space.managerRoleId);
    for (const id of space.agentPool.allowedRoleIds) referenced.add(id);
    if (space.agentPool.defaultReviewerRoleId) referenced.add(space.agentPool.defaultReviewerRoleId);
    if (space.agentPool.defaultVerifierRoleId) referenced.add(space.agentPool.defaultVerifierRoleId);
    for (const d of demands) {
      if (d.leadRoleId) referenced.add(d.leadRoleId);
      for (const id of d.ephemeralRoleIds) referenced.add(id);
    }
    for (const t of tasks) {
      if (t.ownerRoleId) referenced.add(t.ownerRoleId);
    }
    const map = new Map<string, TaskResolvedRole>();
    if (this.#bridge.resolveRole !== undefined) {
      await Promise.all(
        [...referenced].map(async (id) => {
          const found = await this.#bridge.resolveRole!(id).catch(() => null);
          if (found !== null) map.set(found.roleId, found);
        })
      );
    }
    return map;
  }

  async #projectSingleDemand(demandId: string): Promise<DemandView> {
    const demand = this.#store.getDemand(demandId)!;
    const space =
      this.#store.getSpace(demand.projectKey) ??
      defaultProjectSpace(
        demand.projectKey,
        path.basename(demand.projectKey) || demand.projectKey,
        demand.createdAt
      );
    const boundRawTasks = this.#store
      .listTasksByProject(demand.projectKey, { includeArchived: true })
      .filter(
        (t) =>
          t.demandId === demand.demandId && (demand.status === 'archived' || t.archivedAt === null)
      );
    const extraTaskChatIds = [
      ...new Set(
        boundRawTasks.map((t) => t.activeChatId).filter((id): id is string => id !== null)
      )
    ];
    const [projectedTasks, allRoles, activities] = await Promise.all([
      this.#projectTaskViews(boundRawTasks),
      this.#loadAllRolesMap([demand], boundRawTasks, space),
      this.#bridge.listProjectActivity !== undefined
        ? this.#bridge
            .listProjectActivity(demand.projectKey, extraTaskChatIds)
            .catch(() => [] as readonly TaskBridgeChatActivity[])
        : Promise.resolve([] as readonly TaskBridgeChatActivity[])
    ]);
    return this.#projectDemandsAndPool(space, [demand], projectedTasks, allRoles, activities)
      .demands[0]!;
  }

  #projectDemandsAndPool(
    space: ProjectTaskSpaceWithOverview,
    rawDemands: readonly DemandRecord[],
    allProjectedTasks: readonly TaskItemView[],
    rolesById: ReadonlyMap<string, TaskResolvedRole>,
    activities: readonly TaskBridgeChatActivity[]
  ): {
    readonly demands: readonly DemandView[];
    readonly agentPool: ResolvedAgentPoolView;
    readonly demandCounts: DemandCountsView;
  } {
    const tasksByDemand = new Map<string, TaskItemView[]>();
    for (const task of allProjectedTasks) {
      if (task.demandId === null) continue;
      let bucket = tasksByDemand.get(task.demandId);
      if (bucket === undefined) {
        bucket = [];
        tasksByDemand.set(task.demandId, bucket);
      }
      bucket.push(task);
    }

    const activityByChatId = new Map<string, TaskBridgeChatActivity>();
    for (const act of activities) {
      const prev = activityByChatId.get(act.chatId);
      if (prev === undefined || (prev.source === 'task' && act.source !== 'task')) {
        activityByChatId.set(act.chatId, act);
      }
    }

    const views: Array<{ readonly record: DemandRecord; readonly view: DemandView }> = [];
    for (const demand of rawDemands) {
      const boundTasks = (tasksByDemand.get(demand.demandId) ?? []).filter(
        (t) => demand.status === 'archived' || t.archivedAt === null
      );
      const branchSet = new Set<string>(demand.branches);
      const taskDispatchIds = new Set<string>();
      const taskChatIds = new Set<string>();
      const worktreeSet = new Set<string>();
      for (const t of boundTasks) {
        if (t.branch !== null && t.branch.trim() !== '') branchSet.add(t.branch.trim());
        if (t.activeDispatchId !== null) taskDispatchIds.add(t.activeDispatchId);
        if (t.activeChatId !== null) taskChatIds.add(t.activeChatId);
        if (t.worktreePath !== null && t.worktreePath.trim() !== '') {
          worktreeSet.add(t.worktreePath.trim());
        }
      }

      const matchedActivities = activities.filter((act) => {
        if (act.source === 'task') return taskChatIds.has(act.chatId);
        if (
          act.branch !== null &&
          branchSet.has(act.branch) &&
          (!isBaseLikeBranch(act.branch, space.conventions.baseBranch) ||
            demand.branches.includes(act.branch))
        ) {
          return true;
        }
        if (act.dispatchId !== undefined && taskDispatchIds.has(act.dispatchId)) return true;
        if (taskChatIds.has(act.chatId)) return true;
        return false;
      });
      for (const act of matchedActivities) {
        if (
          (act.source === 'dispatch' || act.source === 'peer_binding') &&
          act.directory !== null &&
          act.directory.trim() !== ''
        ) {
          worktreeSet.add(act.directory.trim());
        }
      }

      const ephemeralSet = new Set(demand.ephemeralRoleIds);
      interface MutableParticipant {
        readonly roleId: string;
        isLead: boolean;
        isEphemeral: boolean;
        assignedTaskCount: number;
        completedTaskCount: number;
        hasQuestionTask: boolean;
        readonly extraDuties: Set<string>;
        readonly sessions: Map<string, DemandParticipantSessionView>;
      }
      const byRole = new Map<string, MutableParticipant>();
      const ensureRole = (roleId: string): MutableParticipant => {
        let entry = byRole.get(roleId);
        if (entry === undefined) {
          entry = {
            roleId,
            isLead: demand.leadRoleId === roleId,
            isEphemeral: ephemeralSet.has(roleId),
            assignedTaskCount: 0,
            completedTaskCount: 0,
            hasQuestionTask: false,
            extraDuties: new Set<string>(),
            sessions: new Map<string, DemandParticipantSessionView>()
          };
          byRole.set(roleId, entry);
        }
        return entry;
      };
      const upsertSession = (
        entry: MutableParticipant,
        session: DemandParticipantSessionView
      ): void => {
        // Historical/detached/archived sessions must never surface paused_error.
        const sanitized: DemandParticipantSessionView = session.archived
          ? { ...session, runState: 'idle' }
          : session;
        const prev = entry.sessions.get(sanitized.chatId);
        if (prev === undefined) {
          entry.sessions.set(sanitized.chatId, sanitized);
          return;
        }
        const archived = prev.archived && sanitized.archived;
        const runState = archived
          ? 'idle'
          : runStatePriority(sanitized.runState) >= runStatePriority(prev.runState)
            ? sanitized.runState
            : prev.runState;
        entry.sessions.set(sanitized.chatId, {
          chatId: sanitized.chatId,
          title: sanitized.title || prev.title,
          branch: sanitized.branch ?? prev.branch,
          archived,
          runState,
          updatedAt: sanitized.updatedAt > prev.updatedAt ? sanitized.updatedAt : prev.updatedAt
        });
      };

      if (demand.leadRoleId !== null) {
        ensureRole(demand.leadRoleId);
      }
      for (const ephRoleId of demand.ephemeralRoleIds) {
        const entry = ensureRole(ephRoleId);
        entry.isEphemeral = true;
      }

      for (const t of boundTasks) {
        if (t.ownerRoleId !== null) {
          const entry = ensureRole(t.ownerRoleId);
          entry.assignedTaskCount += 1;
          if (t.effectiveStatus === 'done') entry.completedTaskCount += 1;
          if (
            !t.sessionDetached &&
            t.archivedAt === null &&
            t.status !== 'done' &&
            t.effectiveStatus === 'needs_me' &&
            t.effectiveNeedsMeReason === 'question'
          ) {
            entry.hasQuestionTask = true;
          }
        }
        if (t.activeChatId !== null) {
          const act = activityByChatId.get(t.activeChatId);
          const sessionRoleId = act?.roleId ?? t.ownerRoleId;
          if (sessionRoleId !== null) {
            const entry = ensureRole(sessionRoleId);
            const detached = t.sessionDetached || act?.archived === true;
            const rawState = act?.runState ?? t.pulse?.runState ?? 'idle';
            upsertSession(entry, {
              chatId: t.activeChatId,
              title: act?.title || t.pulse?.title || t.title,
              branch: t.branch ?? act?.branch ?? null,
              archived: detached,
              runState: detached ? 'idle' : rawState,
              updatedAt: act?.updatedAt ?? t.updatedAt
            });
          }
        }
      }

      for (const act of matchedActivities) {
        if (act.roleId === '') continue;
        const entry = ensureRole(act.roleId);
        upsertSession(entry, {
          chatId: act.chatId,
          title: act.title,
          branch: act.branch,
          archived: act.archived,
          runState: act.archived ? 'idle' : act.runState,
          updatedAt: act.updatedAt
        });
        const role = rolesById.get(act.roleId);
        const label = `${act.dispatchTitle ?? ''} ${role?.name ?? ''}`;
        if (act.isReviewDispatch || role?.permissionMode === 'plan') {
          if (/qa|verif|测试|验证/i.test(label)) entry.extraDuties.add('测试验证');
          else entry.extraDuties.add('代码审查');
        } else if (act.source === 'dispatch') {
          entry.extraDuties.add('执行派发');
        } else if (act.source === 'peer_binding') {
          entry.extraDuties.add('分支协作');
        }
      }

      const participants: DemandParticipantView[] = [...byRole.values()]
        .map((entry): DemandParticipantView => {
          const role = rolesById.get(entry.roleId);
          const sessions = [...entry.sessions.values()].sort((a, b) => {
            if (a.archived !== b.archived) return a.archived ? 1 : -1;
            const cmp = b.updatedAt.localeCompare(a.updatedAt);
            return cmp !== 0 ? cmp : a.chatId.localeCompare(b.chatId);
          });
          const liveSessions = sessions.filter((s) => !s.archived);
          const hasWaiting =
            entry.hasQuestionTask || liveSessions.some((s) => s.runState === 'waiting_answer');
          const hasRunning = liveSessions.some(
            (s) => s.runState === 'running' || s.runState === 'queued'
          );

          let activeState: DemandParticipantView['activeState'];
          if (hasWaiting) activeState = 'waiting_answer';
          else if (hasRunning) activeState = 'running';
          else if (demand.status === 'archived') activeState = 'archived';
          else if (role?.archived === true && liveSessions.length === 0) activeState = 'archived';
          else if (
            entry.assignedTaskCount > 0 &&
            entry.completedTaskCount === entry.assignedTaskCount
          ) {
            activeState = 'completed';
          } else {
            activeState = 'idle';
          }

          const duties: string[] = [];
          if (entry.isLead) duties.push('负责人');
          if (entry.assignedTaskCount > 0) duties.push(`执行子任务 (${entry.assignedTaskCount})`);
          if (entry.extraDuties.has('代码审查')) duties.push('代码审查');
          if (entry.extraDuties.has('测试验证')) duties.push('测试验证');
          if (entry.assignedTaskCount === 0 && entry.extraDuties.has('执行派发')) {
            duties.push('执行派发');
          }
          if (duties.length === 0 && entry.extraDuties.has('分支协作')) {
            duties.push('分支协作');
          }
          if (entry.isEphemeral && duties.length === 0) {
            duties.push('临时补位');
          }

          return {
            roleId: entry.roleId,
            roleName: role?.name ?? (entry.roleId === demand.leadRoleId ? '(已删除角色)' : entry.roleId),
            roleAvatar: role?.avatar ?? null,
            permissionMode: role?.permissionMode ?? null,
            isLead: entry.isLead,
            isEphemeral: entry.isEphemeral,
            duties,
            activeState,
            assignedTaskCount: entry.assignedTaskCount,
            completedTaskCount: entry.completedTaskCount,
            sessions
          };
        })
        .sort((a, b) => {
          if (a.isLead !== b.isLead) return a.isLead ? -1 : 1;
          const sp = participantStatePriority(a.activeState) - participantStatePriority(b.activeState);
          if (sp !== 0) return sp;
          const nc = a.roleName.localeCompare(b.roleName);
          return nc !== 0 ? nc : a.roleId.localeCompare(b.roleId);
        });

      let completed = 0;
      let inProgress = 0;
      let needsMe = 0;
      let verified = 0;
      let hasLiveBlocker = false;
      let latestCommitSha = demand.mergeCommitSha;
      let latestCommitAt = '';
      for (const t of boundTasks) {
        if (t.effectiveStatus === 'done') completed += 1;
        else if (t.effectiveStatus === 'in_progress') inProgress += 1;
        else if (t.effectiveStatus === 'needs_me') needsMe += 1;
        if (t.verificationStatus === 'passed') verified += 1;
        if (
          t.archivedAt === null &&
          !t.sessionDetached &&
          t.status !== 'done' &&
          t.effectiveStatus === 'needs_me' &&
          (t.effectiveNeedsMeReason === 'question' || t.effectiveNeedsMeReason === 'blocked')
        ) {
          hasLiveBlocker = true;
        }
        if (
          demand.mergeCommitSha === null &&
          t.commitSha !== null &&
          t.commitSha.trim() !== '' &&
          t.updatedAt >= latestCommitAt
        ) {
          latestCommitSha = t.commitSha.trim();
          latestCommitAt = t.updatedAt;
        }
      }
      if (!hasLiveBlocker) {
        for (const act of matchedActivities) {
          if (
            act.source === 'dispatch' &&
            !act.archived &&
            (act.hasPendingQuestion === true || act.dispatchStatus === 'escalated')
          ) {
            hasLiveBlocker = true;
            break;
          }
        }
      }

      const effectiveStatus: DemandStatus =
        demand.status === 'active' && hasLiveBlocker ? 'blocked' : demand.status;
      const leadRole = demand.leadRoleId !== null ? rolesById.get(demand.leadRoleId) : undefined;

      views.push({
        record: demand,
        view: {
          demandId: demand.demandId,
          projectKey: demand.projectKey,
          title: demand.title,
          status: demand.status,
          effectiveStatus,
          nextStepText: demand.nextStepText,
          nextStepOwner: demand.nextStepOwner,
          nextStepUpdatedAt: demand.nextStepUpdatedAt,
          briefMarkdown: demand.briefMarkdown,
          planSummary: demand.planSummary,
          mergeSummary: demand.mergeSummary,
          leadRoleId: demand.leadRoleId,
          leadRoleName: leadRole?.name ?? null,
          branches: demand.branches,
          worktreePaths: [...worktreeSet],
          allowPaths: demand.allowPaths,
          isolatedExperiment: demand.isolatedExperiment,
          autonomyModeOverride: demand.autonomyModeOverride,
          proposedRoles: demand.proposedRoles,
          ephemeralRoleIds: demand.ephemeralRoleIds,
          mergeCommitSha: demand.mergeCommitSha,
          latestCommitSha,
          participants,
          taskStats: {
            total: boundTasks.length,
            completed,
            inProgress,
            needsMe,
            verified
          },
          taskIds: boundTasks.map((t) => t.taskId),
          revision: demand.revision,
          archivedAt: demand.archivedAt,
          createdAt: demand.createdAt,
          updatedAt: demand.updatedAt
        }
      });
    }

    views.sort((a, b) => {
      const aArch = a.record.status === 'archived';
      const bArch = b.record.status === 'archived';
      if (aArch !== bArch) return aArch ? 1 : -1;
      if (aArch) {
        const aTime = a.record.archivedAt ?? a.record.updatedAt;
        const bTime = b.record.archivedAt ?? b.record.updatedAt;
        const cmp = bTime.localeCompare(aTime);
        return cmp !== 0 ? cmp : a.record.demandId.localeCompare(b.record.demandId);
      }
      if (a.record.sortOrder !== b.record.sortOrder) return a.record.sortOrder - b.record.sortOrder;
      const cmp = b.record.updatedAt.localeCompare(a.record.updatedAt);
      return cmp !== 0 ? cmp : a.record.demandId.localeCompare(b.record.demandId);
    });

    const demands = views.map((v) => v.view);
    const ephemeralDemandByRole = new Map<string, string>();
    const ephemeralRoles: AgentPoolEphemeralRoleView[] = [];
    const activeDemandCountByRole = new Map<string, number>();

    let active = 0;
    let inbox = 0;
    let archived = 0;
    let needsHuman = 0;
    for (const d of demands) {
      if (d.status === 'archived') archived += 1;
      else if (d.status === 'inbox') inbox += 1;
      else active += 1;
      if (
        d.status !== 'archived' &&
        (isPendingDemandGate(d.effectiveStatus) ||
          d.effectiveStatus === 'blocked' ||
          d.taskStats.needsMe > 0)
      ) {
        needsHuman += 1;
      }
      if (d.status !== 'archived' && d.status !== 'inbox') {
        for (const p of d.participants) {
          activeDemandCountByRole.set(p.roleId, (activeDemandCountByRole.get(p.roleId) ?? 0) + 1);
        }
      }
      for (const roleId of d.ephemeralRoleIds) {
        if (!ephemeralDemandByRole.has(roleId) || d.status !== 'archived') {
          ephemeralDemandByRole.set(roleId, d.demandId);
        }
        const role = rolesById.get(roleId);
        ephemeralRoles.push({
          roleId,
          name: role?.name ?? '(已删除角色)',
          avatar: role?.avatar ?? null,
          demandId: d.demandId,
          demandTitle: d.title,
          archived: role?.archived ?? true
        });
      }
    }

    const members: AgentPoolMemberView[] = [...rolesById.values()]
      .map((role): AgentPoolMemberView => {
        const ephemeralDemandId = ephemeralDemandByRole.get(role.roleId) ?? null;
        return {
          roleId: role.roleId,
          name: role.name,
          avatar: role.avatar ?? null,
          permissionMode: role.permissionMode ?? null,
          studioAuthority: role.studioAuthority === true,
          archived: role.archived,
          isEphemeral: ephemeralDemandId !== null,
          ephemeralDemandId,
          activeDemandCount: activeDemandCountByRole.get(role.roleId) ?? 0
        };
      })
      .sort((a, b) => {
        if (a.archived !== b.archived) return a.archived ? 1 : -1;
        const nc = a.name.localeCompare(b.name);
        return nc !== 0 ? nc : a.roleId.localeCompare(b.roleId);
      });

    return {
      demands,
      agentPool: {
        config: space.agentPool,
        members,
        ephemeralRoles
      },
      demandCounts: { active, inbox, archived, needsHuman }
    };
  }

  #assertCanMutate(caller: TaskSpaceCaller): void {
    if (caller.mode === 'agent_session' && caller.permissionMode === 'plan') {
      throw new TaskSpaceError(
        403,
        'plan_mode_readonly',
        'Task space write operations are forbidden while chat permissionMode is "plan".'
      );
    }
  }

  #assertProjectScope(caller: TaskSpaceCaller, projectKey: string): void {
    if (caller.mode !== 'agent_session') return;
    if (!caller.projectKey || caller.projectKey !== projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        'Agent session may only access the task space of its own project.'
      );
    }
  }

  async #resolveHandoffWorktree(
    task: TaskItem,
    inputWorktreePath: string | null | undefined,
    inputBranch: string | null | undefined
  ): Promise<{ readonly worktreePath: string | null; readonly branch: string | null }> {
    let nextWorktreePath = task.worktreePath;
    let nextBranch = inputBranch === undefined ? task.branch : inputBranch;
    if (inputWorktreePath !== undefined) {
      if (inputWorktreePath === null) {
        nextWorktreePath = null;
      } else {
        const wtIdentity = await this.#bridge.resolveProjectIdentity(inputWorktreePath);
        if (wtIdentity.projectKey !== task.projectKey) {
          throw new TaskSpaceError(
            403,
            'task_project_forbidden',
            'Handoff worktree directory must belong to the same project repository.'
          );
        }
        nextWorktreePath = inputWorktreePath;
        if (inputBranch === undefined && wtIdentity.branch !== null) {
          nextBranch = wtIdentity.branch;
        }
      }
    }
    return { worktreePath: nextWorktreePath, branch: nextBranch };
  }

  async #assertTargetChatInProjectScope(
    targetChatId: string,
    projectKey: string,
    caller: TaskSpaceCaller
  ): Promise<void> {
    if (caller.mode !== 'agent_session') return;
    const targetInfo = await this.#bridge.readCompletedTurns(targetChatId);
    if (targetInfo === null) {
      throw new TaskSpaceError(404, 'chat_not_found', `Target chat '${targetChatId}' was not found.`);
    }
    const isSelfOrChild =
      caller.chatId !== undefined &&
      (targetChatId === caller.chatId || targetInfo.parentChatId === caller.chatId);
    if (targetInfo.directory === null) {
      if (!isSelfOrChild) {
        throw new TaskSpaceError(
          403,
          'task_project_forbidden',
          'Agent session cannot target an unrelated no-directory chat.'
        );
      }
      return;
    }
    const targetIdentity = await this.#bridge.resolveProjectIdentity(targetInfo.directory);
    if (targetIdentity.projectKey !== projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        'Target chat belongs to a different project.'
      );
    }
  }

  async #resolveProjectForRequest(
    projectInput: string | undefined,
    caller: TaskSpaceCaller
  ): Promise<ProjectIdentity> {
    const trimmed = projectInput?.trim();
    if (trimmed !== undefined && trimmed !== '') {
      const identity = await this.#bridge.resolveProjectIdentity(trimmed);
      this.#assertProjectScope(caller, identity.projectKey);
      return identity;
    }
    if (caller.mode === 'agent_session') {
      if (caller.workspaceDirectory) {
        const identity = await this.#bridge.resolveProjectIdentity(caller.workspaceDirectory);
        this.#assertProjectScope(caller, identity.projectKey);
        return identity;
      }
      if (caller.projectKey) {
        return {
          projectKey: caller.projectKey,
          displayName: path.basename(caller.projectKey) || caller.projectKey,
          branch: null,
          isWorktree: false
        };
      }
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        'Agent session without a project directory cannot access project task spaces.'
      );
    }
    throw new TaskSpaceError(400, 'invalid_request', "'project' directory path is required.");
  }

  #requireTaskInScope(taskId: string, caller: TaskSpaceCaller): TaskItem {
    const task = this.#store.getTask(taskId);
    if (task === undefined) {
      throw new TaskSpaceError(404, 'task_not_found', `Task '${taskId}' was not found.`);
    }
    this.#assertProjectScope(caller, task.projectKey);
    return task;
  }

  async #resolveActiveRoleId(roleRef: string): Promise<string> {
    const trimmed = roleRef.trim();
    if (trimmed === '') {
      throw new TaskSpaceError(400, 'invalid_request', 'Role reference cannot be empty.');
    }
    if (this.#bridge.resolveRole === undefined) {
      return trimmed;
    }
    const resolved = await this.#bridge.resolveRole(trimmed);
    if (resolved === null) {
      throw new TaskSpaceError(404, 'role_not_found', `Role '${trimmed}' was not found.`);
    }
    if (resolved.archived) {
      throw new TaskSpaceError(409, 'role_archived', `Role '${resolved.name}' is archived.`);
    }
    return resolved.roleId;
  }

  async #readAuthorizedSourceChat(
    sourceChatId: string,
    caller: TaskSpaceCaller
  ): Promise<{
    readonly title: string;
    readonly directory: string | null;
    readonly parentChatId?: string | null;
    readonly roleId?: string;
    readonly turns: readonly TaskConversationTurn[];
  }> {
    const source = await this.#bridge.readCompletedTurns(sourceChatId);
    if (source === null) {
      throw new TaskSpaceError(404, 'chat_not_found', `Chat '${sourceChatId}' was not found.`);
    }
    if (caller.mode === 'agent_session') {
      const isSelf = caller.chatId !== undefined && sourceChatId === caller.chatId;
      const isDirectChild = caller.chatId !== undefined && source.parentChatId === caller.chatId;
      if (!isSelf && !isDirectChild) {
        throw new TaskSpaceError(
          403,
          'share_access_denied',
          'Agent session may only share its own conversation or a direct child conversation.'
        );
      }
    }
    return source;
  }

  #assertShareCanBeReferenced(
    share: TaskShare,
    projectKey: string,
    caller: TaskSpaceCaller
  ): void {
    if (share.revokedAt !== null) {
      throw new TaskSpaceError(403, 'share_access_denied', 'This conversation share has been revoked.');
    }
    if (caller.mode === 'local_owner') return;
    const isSameProject = share.projectKey !== null && share.projectKey === projectKey;
    const isSourceOrTarget =
      caller.chatId !== undefined &&
      (share.sourceChatId === caller.chatId || share.targetChatId === caller.chatId);
    if (!isSameProject && !isSourceOrTarget) {
      throw new TaskSpaceError(
        403,
        'share_access_denied',
        'Caller cannot attach a share outside its authorized scope.'
      );
    }
  }

  #assertShareReadScope(share: TaskShare, caller: TaskSpaceCaller): void {
    if (caller.mode === 'local_owner') return;

    const callerChatId = caller.chatId;
    const callerProjectKey = caller.projectKey ?? null;

    const matchesTargetChat =
      share.targetChatId !== null && callerChatId !== undefined && share.targetChatId === callerChatId;
    const matchesSourceChat = callerChatId !== undefined && share.sourceChatId === callerChatId;
    const matchesNonNullProject =
      share.projectKey !== null &&
      callerProjectKey !== null &&
      share.projectKey === callerProjectKey;

    if (!matchesTargetChat && !matchesSourceChat && !matchesNonNullProject) {
      throw new TaskSpaceError(
        403,
        'share_access_denied',
        'Caller is not authorized to search or read this conversation share.'
      );
    }
  }

  #assertShareSearchReadAccess(share: TaskShare, caller: TaskSpaceCaller): void {
    if (!share.searchable || share.revokedAt !== null) {
      throw new TaskSpaceError(
        403,
        'share_access_denied',
        share.revokedAt !== null
          ? 'This conversation share has been revoked.'
          : 'This conversation share does not enable history search.'
      );
    }
    this.#assertShareReadScope(share, caller);
  }

  async #summarizeTurnsSafely(
    chatId: string,
    title: string,
    cleanTurns: readonly TaskConversationTurn[]
  ): Promise<string> {
    try {
      const draft = await this.#bridge.summarizeConversationDraft({
        chatId,
        title,
        turns: cleanTurns
      });
      if (typeof draft === 'string' && draft.trim() !== '') {
        return redactSharedConversationSecrets(draft.trim());
      }
    } catch {
      // Deterministic non-blocking fallback when model summarization is unavailable or times out.
    }
    return redactSharedConversationSecrets(buildDeterministicSummary(title, cleanTurns));
  }

  async #assertManagerChatInProjectScope(managerChatId: string, projectKey: string): Promise<void> {
    if (managerChatId.trim() === '') {
      throw new TaskSpaceError(400, 'invalid_request', "'managerChatId' cannot be empty.");
    }
    const targetInfo = await this.#bridge.readCompletedTurns(managerChatId);
    if (targetInfo === null) {
      throw new TaskSpaceError(404, 'chat_not_found', `Manager chat '${managerChatId}' was not found.`);
    }
    if (targetInfo.archived === true) {
      throw new TaskSpaceError(409, 'chat_archived', `Manager chat '${managerChatId}' is archived.`);
    }
    if (targetInfo.directory === null) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        'Manager chat must belong to this project directory (cannot bind a no-directory chat).'
      );
    }
    const targetIdentity = await this.#bridge.resolveProjectIdentity(targetInfo.directory);
    if (targetIdentity.projectKey !== projectKey) {
      throw new TaskSpaceError(
        403,
        'task_project_forbidden',
        'Target manager chat belongs to a different project.'
      );
    }
  }

  #validateTaskDependencies(
    projectKey: string,
    currentTaskId: string | undefined,
    rawIds: readonly string[]
  ): readonly string[] {
    if (!Array.isArray(rawIds)) {
      throw new TaskSpaceError(
        400,
        'invalid_task_dependency',
        "'dependsOnTaskIds' must be an array of task IDs."
      );
    }
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawIds) {
      if (typeof raw !== 'string') {
        throw new TaskSpaceError(
          400,
          'invalid_task_dependency',
          "'dependsOnTaskIds' entries must be task ID strings."
        );
      }
      const id = raw.trim();
      if (id === '') {
        throw new TaskSpaceError(
          400,
          'invalid_task_dependency',
          "'dependsOnTaskIds' cannot contain empty task IDs."
        );
      }
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
    if (uniqueIds.length > TASK_SPACE_LIMITS.maxDependsOnCount) {
      throw new TaskSpaceError(
        400,
        'invalid_request',
        `'dependsOnTaskIds' exceeds maximum limit of ${TASK_SPACE_LIMITS.maxDependsOnCount} dependencies.`
      );
    }
    if (currentTaskId !== undefined && seen.has(currentTaskId)) {
      throw new TaskSpaceError(
        400,
        'task_dependency_cycle',
        `Task '${currentTaskId}' cannot depend on itself.`
      );
    }
    if (uniqueIds.length === 0) return [];

    const activeTasks = this.#store.listTasksByProject(projectKey, { includeArchived: false });
    const byId = new Map<string, TaskItem>();
    for (const item of activeTasks) {
      byId.set(item.taskId, item);
    }
    for (const depId of uniqueIds) {
      if (!byId.has(depId)) {
        throw new TaskSpaceError(
          400,
          'invalid_task_dependency',
          `Dependency task '${depId}' does not exist as an active task in this project.`
        );
      }
    }

    if (currentTaskId !== undefined) {
      const visited = new Set<string>();
      const stack = [...uniqueIds];
      while (stack.length > 0) {
        const nodeId = stack.pop()!;
        if (nodeId === currentTaskId) {
          throw new TaskSpaceError(
            400,
            'task_dependency_cycle',
            `Adding dependencies creates a cycle involving task '${currentTaskId}'.`
          );
        }
        if (visited.has(nodeId)) continue;
        visited.add(nodeId);
        const node = byId.get(nodeId);
        if (node !== undefined) {
          for (const nextDep of node.dependsOnTaskIds) {
            if (!visited.has(nextDep)) {
              stack.push(nextDep);
            }
          }
        }
      }
    }

    return uniqueIds;
  }

  async #resolveProjectRoster(space: ProjectTaskSpace): Promise<ResolvedProjectRoster> {
    const slotIds = [
      space.managerRoleId,
      space.roster.executorRoleId,
      space.roster.designerRoleId,
      space.roster.reviewerRoleId,
      space.roster.verifierRoleId
    ];
    const uniqueRoleIds = [...new Set(slotIds.filter((id): id is string => id !== null))];
    const resolvedMap = new Map<string, ResolvedRosterSlot>();

    await Promise.all(
      uniqueRoleIds.map(async (roleId) => {
        if (this.#bridge.resolveRole === undefined) {
          resolvedMap.set(roleId, {
            roleId,
            name: roleId,
            archived: false,
            permissionMode: null
          });
          return;
        }
        try {
          const found = await this.#bridge.resolveRole(roleId);
          if (found !== null) {
            resolvedMap.set(roleId, {
              roleId: found.roleId,
              name: found.name,
              archived: found.archived,
              permissionMode: found.permissionMode ?? null
            });
            return;
          }
        } catch {
          // Fall through to honest missing/archived marker.
        }
        resolvedMap.set(roleId, {
          roleId,
          name: '(已删除角色)',
          archived: true,
          permissionMode: null
        });
      })
    );

    const pick = (id: string | null): ResolvedRosterSlot | null =>
      id === null ? null : (resolvedMap.get(id) ?? null);

    return {
      manager: pick(space.managerRoleId),
      executor: pick(space.roster.executorRoleId),
      designer: pick(space.roster.designerRoleId),
      reviewer: pick(space.roster.reviewerRoleId),
      verifier: pick(space.roster.verifierRoleId)
    };
  }

  async #projectTaskViews(tasks: readonly TaskItem[]): Promise<readonly TaskItemView[]> {
    const result = await this.#projectTaskViewsWithExtraChats(tasks, []);
    return result.views;
  }

  async #projectTaskViewsWithExtraChats(
    tasks: readonly TaskItem[],
    extraChatIds: readonly string[]
  ): Promise<{
    readonly views: readonly TaskItemView[];
    readonly pulseMap: ReadonlyMap<string, TaskExecutionPulse>;
  }> {
    const taskById = new Map<string, TaskItem>();
    for (const task of tasks) {
      taskById.set(task.taskId, task);
    }

    const extraDepTasks: TaskItem[] = [];
    for (const task of tasks) {
      for (const depId of task.dependsOnTaskIds) {
        if (!taskById.has(depId)) {
          const dep = this.#store.getTask(depId);
          if (dep !== undefined && dep.projectKey === task.projectKey) {
            taskById.set(dep.taskId, dep);
            extraDepTasks.push(dep);
          }
        }
      }
    }

    const allTasksForPulse = extraDepTasks.length > 0 ? [...tasks, ...extraDepTasks] : tasks;
    const links: { readonly chatId?: string | null; readonly dispatchId?: string | null }[] = [];
    for (const task of allTasksForPulse) {
      if (task.activeChatId !== null || task.activeDispatchId !== null) {
        links.push({
          chatId: task.activeChatId,
          dispatchId: task.activeDispatchId
        });
      }
    }
    for (const chatId of extraChatIds) {
      links.push({ chatId });
    }

    const pulseMap =
      links.length > 0
        ? await this.#bridge.readExecutionPulses(links)
        : new Map<string, TaskExecutionPulse>();

    const synthesizeBase = (task: TaskItem) => {
      const rawPulse =
        (task.activeChatId !== null ? pulseMap.get(task.activeChatId) : undefined) ??
        (task.activeDispatchId !== null ? pulseMap.get(task.activeDispatchId) : undefined);

      let pulse: TaskExecutionPulse | null = null;
      let sessionDetached = false;

      if (rawPulse !== undefined) {
        sessionDetached = !rawPulse.exists || rawPulse.archived;
        pulse = {
          ...rawPulse,
          sessionDetached
        };
      } else if (task.activeChatId !== null) {
        sessionDetached = true;
        pulse = {
          chatId: task.activeChatId,
          exists: false,
          archived: false,
          title: '',
          runState: 'idle',
          sessionDetached: true
        };
      }

      let effectiveStatus: TaskStatus = task.status;
      let effectiveNeedsMeReason: TaskNeedsMeReason | null = task.needsMeReason;

      if (task.status === 'in_progress' && pulse !== null && !sessionDetached) {
        if (pulse.runState === 'waiting_answer') {
          effectiveStatus = 'needs_me';
          effectiveNeedsMeReason = 'question';
        } else if (pulse.runState === 'paused_error') {
          effectiveStatus = 'needs_me';
          effectiveNeedsMeReason = 'blocked';
        }
      }

      return { task, pulse, sessionDetached, effectiveStatus, effectiveNeedsMeReason };
    };

    const baseById = new Map<string, ReturnType<typeof synthesizeBase>>();
    for (const task of allTasksForPulse) {
      baseById.set(task.taskId, synthesizeBase(task));
    }

    const views = tasks.map((task): TaskItemView => {
      const base = baseById.get(task.taskId)!;
      const total = task.dependsOnTaskIds.length;
      let dependencyState: TaskDependencyState;
      if (total === 0) {
        dependencyState = { total: 0, completed: 0, ready: true, blockingTitles: [] };
      } else {
        let completed = 0;
        const blockingTitles: string[] = [];
        for (const depId of task.dependsOnTaskIds) {
          const depBase = baseById.get(depId);
          if (depBase !== undefined && depBase.effectiveStatus === 'done') {
            completed += 1;
          } else {
            blockingTitles.push(depBase?.task.title ?? depId);
          }
        }
        dependencyState = {
          total,
          completed,
          ready: completed === total,
          blockingTitles
        };
      }
      return {
        ...task,
        effectiveStatus: base.effectiveStatus,
        effectiveNeedsMeReason: base.effectiveNeedsMeReason,
        pulse: base.pulse,
        sessionDetached: base.sessionDetached,
        dependencyState
      };
    });

    return { views, pulseMap };
  }

  #callerActorLabel(caller: TaskSpaceCaller): string {
    if (caller.mode === 'local_owner') return caller.actorLabel ?? 'human';
    return caller.actorLabel ?? caller.roleId ?? caller.chatId ?? 'agent';
  }

  #emitMutated(event: TaskSpaceMutationEvent): void {
    this.#onMutated?.(event);
  }
}

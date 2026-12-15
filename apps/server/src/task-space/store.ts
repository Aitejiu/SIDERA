import { randomBytes } from 'node:crypto';

import type Database from 'better-sqlite3';

import {
  DEFAULT_PROJECT_TEAM_ROSTER,
  isProjectBranchPolicy,
  isProjectReviewPolicy,
  isTaskVerificationStatus,
  TASK_SPACE_LIMITS,
  TaskSpaceError,
  type ProjectTaskSpace,
  type ProjectTeamRoster,
  type TaskCategory,
  type TaskConversationTurn,
  type TaskHandoff,
  type TaskHandoffKind,
  type TaskItem,
  type TaskNeedsMeReason,
  type TaskSelectedTurn,
  type TaskShare,
  type TaskShareMode,
  type TaskShareTargetKind,
  type TaskStatus,
  type TaskVerificationStatus
} from './contracts.js';
import { redactSharedConversationSecrets } from './redact.js';
import type { TaskConversationRetriever } from './retriever.js';
import {
  DEFAULT_AUTONOMY_MODE,
  DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY,
  DEFAULT_PROJECT_OVERVIEW,
  hasProjectOverviewContent,
  isAutonomyMode,
  isProjectMilestoneStatus,
  isWorkstreamGateState,
  type ProjectConventionsWithAutonomy,
  type ProjectMemoNote,
  type ProjectMilestone,
  type ProjectOverview,
  type ProjectTaskSpaceWithOverview,
  type ProjectWorkstreamRecord
} from './types.js';

interface SqliteSpaceRow {
  readonly project_key: string;
  readonly display_name: string;
  readonly manager_role_id: string | null;
  readonly manager_chat_id: string | null;
  readonly blackboard_markdown: string;
  readonly conventions_json?: string;
  readonly roster_json?: string;
  readonly revision: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SqliteTaskRow {
  readonly task_id: string;
  readonly project_key: string;
  readonly title: string;
  readonly category: string;
  readonly status: string;
  readonly needs_me_reason: string | null;
  readonly goal_summary: string;
  readonly progress_summary: string;
  readonly owner_role_id: string | null;
  readonly active_chat_id: string | null;
  readonly active_dispatch_id: string | null;
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly subtopic?: string | null;
  readonly depends_on_json?: string;
  readonly commit_sha?: string | null;
  readonly verification_status?: string;
  readonly verification_summary?: string;
  readonly sort_order: number;
  readonly revision: number;
  readonly archived_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SqliteHandoffRow {
  readonly handoff_id: string;
  readonly task_id: string;
  readonly project_key: string;
  readonly kind: string;
  readonly from_actor: string;
  readonly to_role_id: string | null;
  readonly from_chat_id: string | null;
  readonly to_chat_id: string | null;
  readonly worktree_path: string | null;
  readonly branch: string | null;
  readonly note: string;
  readonly share_id: string | null;
  readonly created_at: string;
}

interface SqliteShareRow {
  readonly share_id: string;
  readonly project_key: string | null;
  readonly task_id: string | null;
  readonly target_kind: string;
  readonly target_chat_id: string | null;
  readonly source_chat_id: string;
  readonly source_title: string;
  readonly mode: string;
  readonly title: string;
  readonly summary_markdown: string;
  readonly selected_turns_json: string;
  readonly snapshot_turn_count: number;
  readonly searchable: number;
  readonly revoked_at: string | null;
  readonly created_by: string;
  readonly created_at: string;
}

function parseStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function parseConventionsJson(raw: string | undefined): ProjectConventionsWithAutonomy {
  if (!raw) return DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY;
    }
    return {
      branchPolicy: isProjectBranchPolicy(parsed.branchPolicy)
        ? parsed.branchPolicy
        : DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY.branchPolicy,
      baseBranch:
        typeof parsed.baseBranch === 'string'
          ? parsed.baseBranch
          : DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY.baseBranch,
      branchPrefix:
        typeof parsed.branchPrefix === 'string'
          ? parsed.branchPrefix
          : DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY.branchPrefix,
      docPaths: parseStringList(parsed.docPaths),
      protectedPaths: parseStringList(parsed.protectedPaths),
      verificationCommands: parseStringList(parsed.verificationCommands),
      reviewPolicy: isProjectReviewPolicy(parsed.reviewPolicy)
        ? parsed.reviewPolicy
        : DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY.reviewPolicy,
      autonomyMode: isAutonomyMode(parsed.autonomyMode)
        ? parsed.autonomyMode
        : DEFAULT_AUTONOMY_MODE
    };
  } catch {
    return DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY;
  }
}

function parseRosterJson(raw: string | undefined): ProjectTeamRoster {
  if (!raw) return DEFAULT_PROJECT_TEAM_ROSTER;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_PROJECT_TEAM_ROSTER;
    }
    const readSlot = (val: unknown): string | null =>
      typeof val === 'string' && val.trim() !== '' ? val.trim() : null;
    return {
      executorRoleId: readSlot(parsed.executorRoleId),
      designerRoleId: readSlot(parsed.designerRoleId),
      reviewerRoleId: readSlot(parsed.reviewerRoleId),
      verifierRoleId: readSlot(parsed.verifierRoleId)
    };
  } catch {
    return DEFAULT_PROJECT_TEAM_ROSTER;
  }
}

function parseDependsOnJson(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  try {
    return parseStringList(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

function parseProjectOverviewJson(raw: string | undefined): ProjectOverview {
  if (!raw) return DEFAULT_PROJECT_OVERVIEW;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return DEFAULT_PROJECT_OVERVIEW;
    }
    const rawOverview = parsed.projectOverview;
    if (typeof rawOverview !== 'object' || rawOverview === null || Array.isArray(rawOverview)) {
      return DEFAULT_PROJECT_OVERVIEW;
    }
    const record = rawOverview as Record<string, unknown>;
    const summary = typeof record.summary === 'string' ? record.summary : '';

    const milestones: ProjectMilestone[] = [];
    if (Array.isArray(record.milestones)) {
      for (const entry of record.milestones) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const m = entry as Record<string, unknown>;
        if (
          typeof m.id !== 'string' ||
          typeof m.title !== 'string' ||
          !isProjectMilestoneStatus(m.status) ||
          typeof m.updatedAt !== 'string'
        ) {
          continue;
        }
        milestones.push({
          id: m.id,
          title: m.title,
          status: m.status,
          ...(typeof m.branch === 'string' && m.branch !== '' ? { branch: m.branch } : {}),
          ...(typeof m.commitSha === 'string' && m.commitSha !== ''
            ? { commitSha: m.commitSha }
            : {}),
          ...(typeof m.summary === 'string' && m.summary !== '' ? { summary: m.summary } : {}),
          updatedAt: m.updatedAt
        });
      }
    }

    const notes: ProjectMemoNote[] = [];
    if (Array.isArray(record.notes)) {
      for (const entry of record.notes) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const n = entry as Record<string, unknown>;
        if (
          typeof n.id !== 'string' ||
          typeof n.text !== 'string' ||
          typeof n.resolved !== 'boolean' ||
          typeof n.createdAt !== 'string'
        ) {
          continue;
        }
        notes.push({
          id: n.id,
          text: n.text,
          resolved: n.resolved,
          createdAt: n.createdAt
        });
      }
    }

    const workstreams: ProjectWorkstreamRecord[] = [];
    if (Array.isArray(record.workstreams)) {
      for (const entry of record.workstreams) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const w = entry as Record<string, unknown>;
        if (
          typeof w.key !== 'string' ||
          w.key === '' ||
          (w.branch !== null && typeof w.branch !== 'string') ||
          (w.subtopic !== null && typeof w.subtopic !== 'string') ||
          typeof w.title !== 'string' ||
          !isWorkstreamGateState(w.gateState) ||
          typeof w.isolatedExperiment !== 'boolean' ||
          typeof w.planSummary !== 'string' ||
          typeof w.mergeSummary !== 'string' ||
          typeof w.updatedAt !== 'string' ||
          (w.archivedAt !== null && typeof w.archivedAt !== 'string')
        ) {
          continue;
        }
        workstreams.push({
          key: w.key,
          branch: w.branch,
          subtopic: w.subtopic,
          title: w.title,
          gateState: w.gateState,
          isolatedExperiment: w.isolatedExperiment,
          planSummary: w.planSummary,
          mergeSummary: w.mergeSummary,
          updatedAt: w.updatedAt,
          archivedAt: w.archivedAt
        });
      }
    }

    return { summary, milestones, notes, workstreams };
  } catch {
    return DEFAULT_PROJECT_OVERVIEW;
  }
}

function serializeConventionsJson(
  conventions: ProjectConventionsWithAutonomy,
  projectOverview: ProjectOverview
): string {
  if (!hasProjectOverviewContent(projectOverview)) {
    return JSON.stringify(conventions);
  }
  const overviewPayload =
    projectOverview.workstreams.length > 0
      ? projectOverview
      : {
          summary: projectOverview.summary,
          milestones: projectOverview.milestones,
          notes: projectOverview.notes
        };
  return JSON.stringify({ ...conventions, projectOverview: overviewPayload });
}

function mapSpaceRow(row: SqliteSpaceRow): ProjectTaskSpaceWithOverview {
  return {
    projectKey: row.project_key,
    displayName: row.display_name,
    managerRoleId: row.manager_role_id,
    managerChatId: row.manager_chat_id,
    blackboardMarkdown: row.blackboard_markdown,
    conventions: parseConventionsJson(row.conventions_json),
    roster: parseRosterJson(row.roster_json),
    projectOverview: parseProjectOverviewJson(row.conventions_json),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapTaskRow(row: SqliteTaskRow): TaskItem {
  const verificationStatus: TaskVerificationStatus = isTaskVerificationStatus(
    row.verification_status
  )
    ? row.verification_status
    : 'unverified';
  return {
    taskId: row.task_id,
    projectKey: row.project_key,
    title: row.title,
    category: row.category as TaskCategory,
    status: row.status as TaskStatus,
    needsMeReason: row.needs_me_reason as TaskNeedsMeReason | null,
    goalSummary: row.goal_summary,
    progressSummary: row.progress_summary,
    ownerRoleId: row.owner_role_id,
    activeChatId: row.active_chat_id,
    activeDispatchId: row.active_dispatch_id,
    worktreePath: row.worktree_path,
    branch: row.branch,
    subtopic: row.subtopic ?? null,
    dependsOnTaskIds: parseDependsOnJson(row.depends_on_json),
    commitSha: row.commit_sha ?? null,
    verificationStatus,
    verificationSummary: row.verification_summary ?? '',
    sortOrder: row.sort_order,
    revision: row.revision,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapHandoffRow(row: SqliteHandoffRow): TaskHandoff {
  return {
    handoffId: row.handoff_id,
    taskId: row.task_id,
    projectKey: row.project_key,
    kind: row.kind as TaskHandoffKind,
    fromActor: row.from_actor,
    toRoleId: row.to_role_id,
    fromChatId: row.from_chat_id,
    toChatId: row.to_chat_id,
    worktreePath: row.worktree_path,
    branch: row.branch,
    note: row.note,
    shareId: row.share_id,
    createdAt: row.created_at
  };
}

function parseSelectedTurnsJson(raw: string): readonly TaskSelectedTurn[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as TaskSelectedTurn[]) : [];
  } catch {
    return [];
  }
}

function mapShareRow(row: SqliteShareRow): TaskShare {
  return {
    shareId: row.share_id,
    projectKey: row.project_key,
    taskId: row.task_id,
    targetKind: row.target_kind as TaskShareTargetKind,
    targetChatId: row.target_chat_id,
    sourceChatId: row.source_chat_id,
    sourceTitle: row.source_title,
    mode: row.mode as TaskShareMode,
    title: row.title,
    summaryMarkdown: row.summary_markdown,
    selectedTurns: parseSelectedTurnsJson(row.selected_turns_json),
    snapshotTurnCount: row.snapshot_turn_count,
    searchable: row.searchable === 1,
    revokedAt: row.revoked_at,
    createdBy: row.created_by,
    createdAt: row.created_at
  };
}

function generateId(prefix: 'tsk' | 'hof' | 'shr'): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export interface UpdateSpaceStoreInput {
  readonly projectKey: string;
  readonly defaultDisplayName: string;
  readonly displayName?: string;
  readonly managerRoleId?: string | null;
  readonly managerChatId?: string | null;
  readonly blackboardMarkdown?: string;
  readonly appendBlackboardMarkdown?: string;
  readonly conventions?: ProjectConventionsWithAutonomy;
  readonly roster?: ProjectTeamRoster;
  readonly projectOverview?: ProjectOverview;
  readonly expectedRevision?: number;
  readonly nowIso: string;
}

export interface CreateTaskStoreInput {
  readonly projectKey: string;
  readonly defaultDisplayName: string;
  readonly title: string;
  readonly category: TaskCategory;
  readonly status: TaskStatus;
  readonly needsMeReason: TaskNeedsMeReason | null;
  readonly goalSummary: string;
  readonly progressSummary: string;
  readonly ownerRoleId: string | null;
  readonly activeChatId: string | null;
  readonly activeDispatchId: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly subtopic: string | null;
  readonly dependsOnTaskIds: readonly string[];
  readonly commitSha: string | null;
  readonly verificationStatus: TaskVerificationStatus;
  readonly verificationSummary: string;
  readonly nowIso: string;
}

export interface UpdateTaskStorePatch {
  readonly title?: string;
  readonly category?: TaskCategory;
  readonly status?: TaskStatus;
  readonly needsMeReason?: TaskNeedsMeReason | null;
  readonly goalSummary?: string;
  readonly progressSummary?: string;
  readonly ownerRoleId?: string | null;
  readonly activeChatId?: string | null;
  readonly activeDispatchId?: string | null;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
  readonly subtopic?: string | null;
  readonly dependsOnTaskIds?: readonly string[];
  readonly commitSha?: string | null;
  readonly verificationStatus?: TaskVerificationStatus;
  readonly verificationSummary?: string;
  readonly sortOrder?: number;
  readonly archived?: boolean;
}

export interface CommitHandoffStoreInput {
  readonly taskId: string;
  readonly expectedRevision?: number;
  readonly kind: TaskHandoffKind;
  readonly fromActor: string;
  readonly toRoleId: string | null;
  readonly fromChatId: string | null;
  readonly toChatId: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly note: string;
  readonly shareId: string | null;
  readonly taskUpdates: {
    readonly status?: TaskStatus;
    readonly needsMeReason?: TaskNeedsMeReason | null;
    readonly progressSummary?: string;
    readonly ownerRoleId?: string | null;
    readonly activeChatId?: string | null;
    readonly activeDispatchId?: string | null;
    readonly worktreePath?: string | null;
    readonly branch?: string | null;
    readonly subtopic?: string | null;
  };
  readonly nowIso: string;
}

export interface CreateShareStoreInput {
  readonly shareId?: string;
  readonly projectKey: string | null;
  readonly defaultDisplayName?: string;
  readonly taskId: string | null;
  readonly targetKind: TaskShareTargetKind;
  readonly targetChatId: string | null;
  readonly sourceChatId: string;
  readonly sourceTitle: string;
  readonly mode: TaskShareMode;
  readonly title: string;
  readonly summaryMarkdown: string;
  readonly selectedTurns: readonly TaskSelectedTurn[];
  readonly snapshotTurnCount: number;
  readonly searchable: boolean;
  readonly indexedTurns?: readonly TaskConversationTurn[];
  readonly createdBy: string;
  readonly nowIso: string;
}

/**
 * Transactional SQLite store for `task_spaces`, `task_items`, `task_handoffs`,
 * and `task_shares` (delegating FTS5 turn indexing to `TaskConversationRetriever`).
 */
export class TaskSpaceStore {
  readonly #db: Database.Database;
  readonly #retriever: TaskConversationRetriever;

  constructor(db: Database.Database, retriever: TaskConversationRetriever) {
    this.#db = db;
    this.#retriever = retriever;
  }

  getSpace(projectKey: string): ProjectTaskSpaceWithOverview | undefined {
    const row = this.#db
      .prepare('SELECT * FROM task_spaces WHERE project_key = ?')
      .get(projectKey) as SqliteSpaceRow | undefined;
    return row ? mapSpaceRow(row) : undefined;
  }

  listSpaces(): readonly ProjectTaskSpaceWithOverview[] {
    const rows = this.#db
      .prepare('SELECT * FROM task_spaces ORDER BY updated_at DESC, project_key ASC')
      .all() as SqliteSpaceRow[];
    return rows.map(mapSpaceRow);
  }

  listAllActiveTasks(): readonly TaskItem[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM task_items
         WHERE archived_at IS NULL
         ORDER BY project_key ASC, sort_order ASC, created_at ASC, task_id ASC`
      )
      .all() as SqliteTaskRow[];
    return rows.map(mapTaskRow);
  }

  listTasksByProject(
    projectKey: string,
    options: { readonly includeArchived?: boolean } = {}
  ): readonly TaskItem[] {
    const whereArchive = options.includeArchived === true ? '' : 'AND archived_at IS NULL';
    const rows = this.#db
      .prepare(
        `SELECT * FROM task_items
         WHERE project_key = ? ${whereArchive}
         ORDER BY sort_order ASC, created_at ASC, task_id ASC`
      )
      .all(projectKey) as SqliteTaskRow[];
    return rows.map(mapTaskRow);
  }

  getTask(taskId: string): TaskItem | undefined {
    const row = this.#db
      .prepare('SELECT * FROM task_items WHERE task_id = ?')
      .get(taskId) as SqliteTaskRow | undefined;
    return row ? mapTaskRow(row) : undefined;
  }

  findTaskByActiveDispatchId(dispatchId: string): TaskItem | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM task_items
         WHERE active_dispatch_id = ? AND archived_at IS NULL
         ORDER BY updated_at DESC
         LIMIT 1`
      )
      .get(dispatchId) as SqliteTaskRow | undefined;
    return row ? mapTaskRow(row) : undefined;
  }

  updateSpace(input: UpdateSpaceStoreInput): ProjectTaskSpaceWithOverview {
    const run = this.#db.transaction((): ProjectTaskSpaceWithOverview => {
      const existing = this.getSpace(input.projectKey);
      if (existing === undefined) {
        if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
          throw new TaskSpaceError(
            409,
            'revision_conflict',
            `Expected task space revision ${input.expectedRevision}, but project '${input.projectKey}' is at revision 0.`
          );
        }
        const blackboard =
          input.blackboardMarkdown !== undefined
            ? input.blackboardMarkdown
            : input.appendBlackboardMarkdown !== undefined
              ? input.appendBlackboardMarkdown
              : '';
        if (Buffer.byteLength(blackboard, 'utf8') > TASK_SPACE_LIMITS.maxBlackboardBytes) {
          throw new TaskSpaceError(
            400,
            'invalid_request',
            `Blackboard markdown exceeds maximum size of ${TASK_SPACE_LIMITS.maxBlackboardBytes} bytes.`
          );
        }
        const displayName = input.displayName ?? input.defaultDisplayName;
        const conventionsJson = serializeConventionsJson(
          input.conventions ?? DEFAULT_PROJECT_CONVENTIONS_WITH_AUTONOMY,
          input.projectOverview ?? DEFAULT_PROJECT_OVERVIEW
        );
        const rosterJson = JSON.stringify(input.roster ?? DEFAULT_PROJECT_TEAM_ROSTER);
        this.#db
          .prepare(
            `INSERT INTO task_spaces (
              project_key, display_name, manager_role_id, manager_chat_id,
              blackboard_markdown, conventions_json, roster_json,
              revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
          .run(
            input.projectKey,
            displayName,
            input.managerRoleId ?? null,
            input.managerChatId ?? null,
            blackboard,
            conventionsJson,
            rosterJson,
            input.nowIso,
            input.nowIso
          );
        return this.getSpace(input.projectKey)!;
      }

      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        throw new TaskSpaceError(
          409,
          'revision_conflict',
          `Expected task space revision ${input.expectedRevision}, but current revision is ${existing.revision}.`
        );
      }

      let nextBlackboard = existing.blackboardMarkdown;
      if (input.blackboardMarkdown !== undefined) {
        nextBlackboard = input.blackboardMarkdown;
      } else if (input.appendBlackboardMarkdown !== undefined) {
        const chunk = input.appendBlackboardMarkdown;
        nextBlackboard =
          existing.blackboardMarkdown.trim() === ''
            ? chunk
            : `${existing.blackboardMarkdown.replace(/\s+$/, '')}\n\n${chunk}`;
      }
      if (Buffer.byteLength(nextBlackboard, 'utf8') > TASK_SPACE_LIMITS.maxBlackboardBytes) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Blackboard markdown exceeds maximum size of ${TASK_SPACE_LIMITS.maxBlackboardBytes} bytes.`
        );
      }

      const nextDisplayName = input.displayName ?? existing.displayName;
      const nextManagerRoleId =
        input.managerRoleId === undefined ? existing.managerRoleId : input.managerRoleId;
      const nextManagerChatId =
        input.managerChatId === undefined ? existing.managerChatId : input.managerChatId;
      const nextConventions = input.conventions ?? existing.conventions;
      const nextRoster = input.roster ?? existing.roster;
      const nextProjectOverview = input.projectOverview ?? existing.projectOverview;

      const res = this.#db
        .prepare(
          `UPDATE task_spaces
           SET display_name = ?,
               manager_role_id = ?,
               manager_chat_id = ?,
               blackboard_markdown = ?,
               conventions_json = ?,
               roster_json = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE project_key = ? AND revision = ?`
        )
        .run(
          nextDisplayName,
          nextManagerRoleId,
          nextManagerChatId,
          nextBlackboard,
          serializeConventionsJson(nextConventions, nextProjectOverview),
          JSON.stringify(nextRoster),
          input.nowIso,
          input.projectKey,
          existing.revision
        );
      if (res.changes !== 1) {
        throw new TaskSpaceError(409, 'revision_conflict', 'Task space was modified concurrently.');
      }
      return this.getSpace(input.projectKey)!;
    });
    return run();
  }

  createTask(input: CreateTaskStoreInput): { readonly space: ProjectTaskSpace; readonly task: TaskItem } {
    const run = this.#db.transaction(() => {
      const space = this.#ensureSpaceRow(input.projectKey, input.defaultDisplayName, input.nowIso);
      const maxOrderRow = this.#db
        .prepare(
          'SELECT MAX(sort_order) AS max_order FROM task_items WHERE project_key = ? AND status = ?'
        )
        .get(input.projectKey, input.status) as { readonly max_order: number | null } | undefined;
      const sortOrder = (maxOrderRow?.max_order ?? 0) + 1000;
      const taskId = generateId('tsk');

      this.#db
        .prepare(
          `INSERT INTO task_items (
            task_id, project_key, title, category, status, needs_me_reason,
            goal_summary, progress_summary, owner_role_id, active_chat_id,
            active_dispatch_id, worktree_path, branch,
            subtopic, depends_on_json, commit_sha, verification_status, verification_summary,
            sort_order, revision, archived_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`
        )
        .run(
          taskId,
          input.projectKey,
          input.title,
          input.category,
          input.status,
          input.needsMeReason,
          input.goalSummary,
          input.progressSummary,
          input.ownerRoleId,
          input.activeChatId,
          input.activeDispatchId,
          input.worktreePath,
          input.branch,
          input.subtopic,
          JSON.stringify(input.dependsOnTaskIds),
          input.commitSha,
          input.verificationStatus,
          input.verificationSummary,
          sortOrder,
          input.nowIso,
          input.nowIso
        );

      return { space, task: this.getTask(taskId)! };
    });
    return run();
  }

  deleteTask(taskId: string): void {
    this.#db.prepare('DELETE FROM task_items WHERE task_id = ?').run(taskId);
  }

  updateTask(
    taskId: string,
    patch: UpdateTaskStorePatch,
    expectedRevision: number | undefined,
    nowIso: string
  ): TaskItem {
    const run = this.#db.transaction((): TaskItem => {
      const existing = this.getTask(taskId);
      if (existing === undefined) {
        throw new TaskSpaceError(404, 'task_not_found', `Task '${taskId}' was not found.`);
      }
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new TaskSpaceError(
          409,
          'revision_conflict',
          `Expected task revision ${expectedRevision}, but current revision is ${existing.revision}.`
        );
      }

      const nextStatus = patch.status ?? existing.status;
      let nextNeedsMeReason: TaskNeedsMeReason | null;
      if (patch.needsMeReason !== undefined) {
        nextNeedsMeReason = patch.needsMeReason;
      } else if (nextStatus !== 'needs_me') {
        nextNeedsMeReason = null;
      } else {
        nextNeedsMeReason = existing.needsMeReason ?? 'manual';
      }

      const nextArchivedAt =
        patch.archived === undefined
          ? existing.archivedAt
          : patch.archived
            ? existing.archivedAt ?? nowIso
            : null;

      const res = this.#db
        .prepare(
          `UPDATE task_items
           SET title = ?,
               category = ?,
               status = ?,
               needs_me_reason = ?,
               goal_summary = ?,
               progress_summary = ?,
               owner_role_id = ?,
               active_chat_id = ?,
               active_dispatch_id = ?,
               worktree_path = ?,
               branch = ?,
               subtopic = ?,
               depends_on_json = ?,
               commit_sha = ?,
               verification_status = ?,
               verification_summary = ?,
               sort_order = ?,
               archived_at = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE task_id = ? AND revision = ?`
        )
        .run(
          patch.title ?? existing.title,
          patch.category ?? existing.category,
          nextStatus,
          nextNeedsMeReason,
          patch.goalSummary ?? existing.goalSummary,
          patch.progressSummary ?? existing.progressSummary,
          patch.ownerRoleId === undefined ? existing.ownerRoleId : patch.ownerRoleId,
          patch.activeChatId === undefined ? existing.activeChatId : patch.activeChatId,
          patch.activeDispatchId === undefined ? existing.activeDispatchId : patch.activeDispatchId,
          patch.worktreePath === undefined ? existing.worktreePath : patch.worktreePath,
          patch.branch === undefined ? existing.branch : patch.branch,
          patch.subtopic === undefined ? existing.subtopic : patch.subtopic,
          JSON.stringify(
            patch.dependsOnTaskIds === undefined
              ? existing.dependsOnTaskIds
              : patch.dependsOnTaskIds
          ),
          patch.commitSha === undefined ? existing.commitSha : patch.commitSha,
          patch.verificationStatus ?? existing.verificationStatus,
          patch.verificationSummary ?? existing.verificationSummary,
          patch.sortOrder ?? existing.sortOrder,
          nextArchivedAt,
          nowIso,
          taskId,
          existing.revision
        );
      if (res.changes !== 1) {
        throw new TaskSpaceError(409, 'revision_conflict', 'Task was modified concurrently.');
      }
      return this.getTask(taskId)!;
    });
    return run();
  }

  commitHandoff(input: CommitHandoffStoreInput): { readonly task: TaskItem; readonly handoff: TaskHandoff } {
    const run = this.#db.transaction(() => {
      const existing = this.getTask(input.taskId);
      if (existing === undefined) {
        throw new TaskSpaceError(404, 'task_not_found', `Task '${input.taskId}' was not found.`);
      }
      if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
        throw new TaskSpaceError(
          409,
          'revision_conflict',
          `Expected task revision ${input.expectedRevision}, but current revision is ${existing.revision}.`
        );
      }

      const handoffId = generateId('hof');
      this.#db
        .prepare(
          `INSERT INTO task_handoffs (
            handoff_id, task_id, project_key, kind, from_actor,
            to_role_id, from_chat_id, to_chat_id, worktree_path,
            branch, note, share_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          handoffId,
          existing.taskId,
          existing.projectKey,
          input.kind,
          input.fromActor,
          input.toRoleId,
          input.fromChatId,
          input.toChatId,
          input.worktreePath,
          input.branch,
          input.note,
          input.shareId,
          input.nowIso
        );

      const u = input.taskUpdates;
      const nextStatus = u.status ?? existing.status;
      const nextNeedsMeReason =
        u.needsMeReason !== undefined
          ? u.needsMeReason
          : nextStatus !== 'needs_me'
            ? null
            : existing.needsMeReason;

      const res = this.#db
        .prepare(
          `UPDATE task_items
           SET status = ?,
               needs_me_reason = ?,
               progress_summary = ?,
               owner_role_id = ?,
               active_chat_id = ?,
               active_dispatch_id = ?,
               worktree_path = ?,
               branch = ?,
               subtopic = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE task_id = ? AND revision = ?`
        )
        .run(
          nextStatus,
          nextNeedsMeReason,
          u.progressSummary ?? existing.progressSummary,
          u.ownerRoleId === undefined ? existing.ownerRoleId : u.ownerRoleId,
          u.activeChatId === undefined ? existing.activeChatId : u.activeChatId,
          u.activeDispatchId === undefined ? existing.activeDispatchId : u.activeDispatchId,
          u.worktreePath === undefined ? existing.worktreePath : u.worktreePath,
          u.branch === undefined ? existing.branch : u.branch,
          u.subtopic === undefined ? existing.subtopic : u.subtopic,
          input.nowIso,
          existing.taskId,
          existing.revision
        );
      if (res.changes !== 1) {
        throw new TaskSpaceError(409, 'revision_conflict', 'Task was modified concurrently.');
      }

      const handoffRow = this.#db
        .prepare('SELECT * FROM task_handoffs WHERE handoff_id = ?')
        .get(handoffId) as SqliteHandoffRow;
      return {
        task: this.getTask(existing.taskId)!,
        handoff: mapHandoffRow(handoffRow)
      };
    });
    return run();
  }

  listHandoffsByTask(taskId: string): readonly TaskHandoff[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM task_handoffs
         WHERE task_id = ?
         ORDER BY created_at ASC, handoff_id ASC`
      )
      .all(taskId) as SqliteHandoffRow[];
    return rows.map(mapHandoffRow);
  }

  createShare(input: CreateShareStoreInput): TaskShare {
    const run = this.#db.transaction((): TaskShare => {
      if (input.projectKey !== null && input.defaultDisplayName !== undefined) {
        this.#ensureSpaceRow(input.projectKey, input.defaultDisplayName, input.nowIso);
      }

      const shareId = input.shareId ?? generateId('shr');
      const cleanSummary = redactSharedConversationSecrets(input.summaryMarkdown);
      const cleanSelectedTurns: TaskSelectedTurn[] = input.selectedTurns.map((turn) => ({
        turnIndex: turn.turnIndex,
        userText: redactSharedConversationSecrets(turn.userText),
        assistantText: redactSharedConversationSecrets(turn.assistantText)
      }));

      this.#db
        .prepare(
          `INSERT INTO task_shares (
            share_id, project_key, task_id, target_kind, target_chat_id,
            source_chat_id, source_title, mode, title, summary_markdown,
            selected_turns_json, snapshot_turn_count, searchable, revoked_at,
            created_by, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          shareId,
          input.projectKey,
          input.taskId,
          input.targetKind,
          input.targetChatId,
          input.sourceChatId,
          input.sourceTitle,
          input.mode,
          input.title,
          cleanSummary,
          JSON.stringify(cleanSelectedTurns),
          input.snapshotTurnCount,
          input.searchable ? 1 : 0,
          input.createdBy,
          input.nowIso
        );

      if (input.searchable && input.indexedTurns !== undefined && input.indexedTurns.length > 0) {
        this.#retriever.indexTurns(shareId, input.indexedTurns);
      }

      return this.getShare(shareId)!;
    });
    return run();
  }

  updateShareTargetChat(shareId: string, targetChatId: string): TaskShare {
    const res = this.#db
      .prepare('UPDATE task_shares SET target_chat_id = ? WHERE share_id = ?')
      .run(targetChatId, shareId);
    if (res.changes !== 1) {
      throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
    }
    return this.getShare(shareId)!;
  }

  deleteShare(shareId: string): void {
    const run = this.#db.transaction(() => {
      this.#retriever.deleteIndex(shareId);
      this.#db.prepare('DELETE FROM task_shares WHERE share_id = ?').run(shareId);
    });
    run();
  }

  getShare(shareId: string): TaskShare | undefined {
    const row = this.#db
      .prepare('SELECT * FROM task_shares WHERE share_id = ?')
      .get(shareId) as SqliteShareRow | undefined;
    return row ? mapShareRow(row) : undefined;
  }

  revokeShare(shareId: string, nowIso: string): TaskShare {
    const run = this.#db.transaction((): TaskShare => {
      const existing = this.getShare(shareId);
      if (existing === undefined) {
        throw new TaskSpaceError(404, 'share_not_found', `Share '${shareId}' was not found.`);
      }
      if (existing.revokedAt !== null) {
        return existing;
      }
      this.#db
        .prepare('UPDATE task_shares SET revoked_at = ? WHERE share_id = ?')
        .run(nowIso, shareId);
      return this.getShare(shareId)!;
    });
    return run();
  }

  listSharesByTask(taskId: string): readonly TaskShare[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM task_shares
         WHERE task_id = ?
         ORDER BY created_at DESC, share_id DESC`
      )
      .all(taskId) as SqliteShareRow[];
    return rows.map(mapShareRow);
  }

  listBlackboardSharesByProject(projectKey: string): readonly TaskShare[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM task_shares
         WHERE project_key = ? AND target_kind = 'blackboard'
         ORDER BY created_at DESC, share_id DESC`
      )
      .all(projectKey) as SqliteShareRow[];
    return rows.map(mapShareRow);
  }

  countBlackboardSharesByProject(): ReadonlyMap<string, number> {
    const rows = this.#db
      .prepare(
        `SELECT project_key, COUNT(*) AS cnt
         FROM task_shares
         WHERE project_key IS NOT NULL AND target_kind = 'blackboard'
         GROUP BY project_key`
      )
      .all() as { readonly project_key: string; readonly cnt: number }[];
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.project_key, row.cnt);
    }
    return counts;
  }

  #ensureSpaceRow(projectKey: string, defaultDisplayName: string, nowIso: string): ProjectTaskSpace {
    const existing = this.getSpace(projectKey);
    if (existing !== undefined) return existing;
    this.#db
      .prepare(
        `INSERT INTO task_spaces (
          project_key, display_name, manager_role_id, manager_chat_id,
          blackboard_markdown, conventions_json, roster_json,
          revision, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, '', '{}', '{}', 1, ?, ?)`
      )
      .run(projectKey, defaultDisplayName, nowIso, nowIso);
    return this.getSpace(projectKey)!;
  }
}

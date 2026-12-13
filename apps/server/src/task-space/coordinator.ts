import path from 'node:path';

import {
  isTaskCategory,
  isTaskHandoffKind,
  isTaskNeedsMeReason,
  isTaskShareDeliveryMode,
  isTaskShareMode,
  isTaskShareTargetKind,
  isTaskStatus,
  TASK_SPACE_LIMITS,
  TaskSpaceError,
  type ConversationSharePreview,
  type CreateConversationShareInput,
  type CreateConversationShareResult,
  type CreateTaskInput,
  type HandoffTaskInput,
  type HandoffTaskResult,
  type ListTasksFilter,
  type ProjectIdentity,
  type ProjectTaskBoardView,
  type ProjectTaskSpace,
  type ProjectTaskSpaceSummary,
  type ReadSharedTurnsResult,
  type SearchSharedConversationResult,
  type TaskCategory,
  type TaskConversationTurn,
  type TaskDetailView,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskItem,
  type TaskItemView,
  type TaskNeedsMeReason,
  type TaskSelectedTurn,
  type TaskShare,
  type TaskShareDeliveryMode,
  type TaskSpaceCaller,
  type TaskSpaceStats,
  type TaskStatus,
  type UpdateProjectBoardInput,
  type UpdateTaskInput
} from './contracts.js';
import { redactSharedConversationSecrets } from './redact.js';
import type { TaskConversationRetriever } from './retriever.js';
import type { TaskSpaceStore } from './store.js';

export interface TaskSpaceMutationEvent {
  readonly projectKey?: string | null;
  readonly taskId?: string;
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

function computeStats(views: readonly TaskItemView[]): TaskSpaceStats {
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
    needsMe,
    done
  };
}

function buildHandoffPromptCapsule(input: {
  readonly task: TaskItem;
  readonly space: ProjectTaskSpace;
  readonly kind: string;
  readonly fromActor: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly note: string;
  readonly share?: TaskShare;
}): string {
  const sections: string[] = [
    '[SIDERA Task Handoff]',
    `- Task ID: ${input.task.taskId}`,
    `- Title: ${input.task.title}`,
    `- Category: ${input.task.category}`,
    `- Handoff Kind: ${input.kind} (from: ${input.fromActor})`,
    `- Workspace: ${input.worktreePath}${input.branch ? ` (branch: ${input.branch})` : ''}`,
    ''
  ];

  if (input.task.goalSummary.trim() !== '') {
    sections.push('## Task Goal', input.task.goalSummary.trim(), '');
  }
  if (input.task.progressSummary.trim() !== '') {
    sections.push('## Latest Progress', input.task.progressSummary.trim(), '');
  }
  if (input.note.trim() !== '') {
    sections.push('## Handoff Note', input.note.trim(), '');
  }
  if (input.space.blackboardMarkdown.trim() !== '') {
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

  async listProjectSummaries(caller: TaskSpaceCaller): Promise<readonly ProjectTaskSpaceSummary[]> {
    const spaces = this.#store.listSpaces();
    const allTasks = this.#store.listAllActiveTasks();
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

    const spaceByProject = new Map<string, ProjectTaskSpace>();
    for (const space of filteredSpaces) {
      spaceByProject.set(space.projectKey, space);
    }

    const projectKeys = new Set<string>([
      ...spaceByProject.keys(),
      ...tasksByProject.keys()
    ]);

    const summaries: ProjectTaskSpaceSummary[] = [];
    for (const projectKey of projectKeys) {
      const space = spaceByProject.get(projectKey);
      const views = tasksByProject.get(projectKey) ?? [];
      const stats = computeStats(views);
      const hasBlackboard =
        (space?.blackboardMarkdown.trim().length ?? 0) > 0 ||
        (blackboardShareCounts.get(projectKey) ?? 0) > 0;
      const managerRoleId = space?.managerRoleId ?? null;

      // Silent empty-state invariant: omit projects with 0 tasks, empty blackboard, and no bound manager.
      if (stats.total === 0 && !hasBlackboard && managerRoleId === null) {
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
        hasBlackboard,
        managerRoleId
      });
    }

    return summaries;
  }

  async getProjectBoard(
    projectInput: string | undefined,
    caller: TaskSpaceCaller
  ): Promise<ProjectTaskBoardView> {
    const identity = await this.#resolveProjectForRequest(projectInput, caller);
    const persistedSpace = this.#store.getSpace(identity.projectKey);
    const nowIso = this.#now();
    const space: ProjectTaskSpace = persistedSpace ?? {
      projectKey: identity.projectKey,
      displayName: identity.displayName,
      managerRoleId: null,
      managerChatId: null,
      blackboardMarkdown: '',
      revision: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const rawTasks = this.#store.listTasksByProject(identity.projectKey, { includeArchived: false });
    const tasks = await this.#projectTaskViews(rawTasks);
    const stats = computeStats(tasks);
    const blackboardShares = this.#store.listBlackboardSharesByProject(identity.projectKey);

    return {
      space,
      currentBranch: identity.branch,
      isWorktree: identity.isWorktree,
      stats,
      tasks,
      blackboardShares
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
    const filtered =
      filter.status === undefined
        ? projected
        : projected.filter((item) => item.effectiveStatus === filter.status);

    return {
      projectKey: identity.projectKey,
      displayName: space?.displayName ?? identity.displayName,
      stats: computeStats(projected),
      tasks: filtered
    };
  }

  async updateProjectBoard(
    input: UpdateProjectBoardInput,
    caller: TaskSpaceCaller
  ): Promise<ProjectTaskSpace> {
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
      await this.#assertTargetChatInProjectScope(input.managerChatId, identity.projectKey, caller);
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
      ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
      nowIso: this.#now()
    });

    this.#emitMutated({ projectKey: updated.projectKey, revision: updated.revision });
    return updated;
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

    const { task } = this.#store.createTask({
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
      nowIso: this.#now()
    });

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
        return handoffResult.task;
      } catch (error) {
        try {
          this.#store.deleteTask(task.taskId);
        } catch {
          // Best-effort rollback of freshly created task on failed one-step dispatch.
        }
        throw error;
      }
    }

    this.#emitMutated({ projectKey: task.projectKey, taskId: task.taskId, revision: task.revision });
    const [projected] = await this.#projectTaskViews([task]);
    return projected!;
  }

  async getTaskDetail(taskId: string, caller: TaskSpaceCaller): Promise<TaskDetailView> {
    const task = this.#requireTaskInScope(taskId, caller);
    const space = this.#store.getSpace(task.projectKey) ?? {
      projectKey: task.projectKey,
      displayName: path.basename(task.projectKey) || task.projectKey,
      managerRoleId: null,
      managerChatId: null,
      blackboardMarkdown: '',
      revision: 0,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };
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

    const updated = this.#store.updateTask(
      existing.taskId,
      {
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
        ...(input.sortOrder === undefined ? {} : { sortOrder: input.sortOrder }),
        ...(input.archived === undefined ? {} : { archived: input.archived })
      },
      input.expectedRevision,
      this.#now()
    );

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
    const space = this.#store.getSpace(task.projectKey) ?? {
      projectKey: task.projectKey,
      displayName: path.basename(task.projectKey) || task.projectKey,
      managerRoleId: null,
      managerChatId: null,
      blackboardMarkdown: '',
      revision: 0,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt
    };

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
      const nextWorktree = await this.#resolveHandoffWorktree(
        task,
        input.worktreePath,
        input.branch
      );
      const worktreeDir = nextWorktree.worktreePath ?? task.projectKey;
      const reworkPrompt = buildHandoffPromptCapsule({
        task,
        space,
        kind: 'review_verdict (rework)',
        fromActor,
        worktreePath: worktreeDir,
        branch: nextWorktree.branch,
        note: note || 'Please revise based on review feedback.'
      });
      const delivered = await this.#bridge.deliverHandoffPrompt({
        ...(targetChatId ? { targetChatId } : {}),
        ...(targetRoleId
          ? {
              createIfMissing: {
                roleId: targetRoleId,
                directory: worktreeDir,
                title: `[Task] ${task.title}`,
                topic: space.displayName,
                ...(nextWorktree.branch ? { subtopic: nextWorktree.branch } : {})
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
          worktreePath: nextWorktree.worktreePath,
          branch: nextWorktree.branch
        },
        nowIso: this.#now()
      });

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

    // Step 1: Validate target role existence BEFORE any side effect or prompt delivery.
    const resolvedRoleId = await this.#resolveActiveRoleId(rawTargetRole);

    // Step 2: Validate optional worktreePath belongs to same project before delivery.
    const nextWorktree = await this.#resolveHandoffWorktree(
      task,
      input.worktreePath,
      input.branch
    );
    const nextWorktreePath = nextWorktree.worktreePath;
    const nextBranch = nextWorktree.branch;
    if (input.toChatId !== undefined && input.toChatId !== null) {
      await this.#assertTargetChatInProjectScope(input.toChatId, task.projectKey, caller);
    }

    const effectiveWorkDir = nextWorktreePath ?? task.projectKey;
    const fromChatId =
      input.fromChatId ?? (caller.mode === 'agent_session' ? caller.chatId ?? null : null) ?? task.activeChatId;

    // Step 3: Resolve existing shareId or create an automatic searchable snapshot of fromChatId.
    let attachedShare: TaskShare | undefined;
    let createdAutoShareId: string | undefined;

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

    // Step 4: Assemble clean handoff prompt and deliver FIRST before committing task_items/task_handoffs.
    const handoffPrompt = buildHandoffPromptCapsule({
      task,
      space,
      kind: input.kind,
      fromActor,
      worktreePath: effectiveWorkDir,
      branch: nextBranch,
      note,
      ...(attachedShare === undefined ? {} : { share: attachedShare })
    });

    const preferredTargetChatId =
      input.toChatId ?? (input.kind === 'assign_manager' ? space.managerChatId : null);

    let delivered: { readonly chatId: string; readonly inputId: string };
    try {
      delivered = await this.#bridge.deliverHandoffPrompt({
        ...(preferredTargetChatId ? { targetChatId: preferredTargetChatId } : {}),
        createIfMissing: {
          roleId: resolvedRoleId,
          directory: effectiveWorkDir,
          title: `[Task] ${task.title}`,
          topic: space.displayName,
          ...(nextBranch ? { subtopic: nextBranch } : {})
        },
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
        worktreePath: nextWorktreePath,
        branch: nextBranch
      },
      nowIso: this.#now()
    });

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

  async #projectTaskViews(tasks: readonly TaskItem[]): Promise<readonly TaskItemView[]> {
    if (tasks.length === 0) return [];

    const links: { readonly chatId?: string | null; readonly dispatchId?: string | null }[] = [];
    for (const task of tasks) {
      if (task.activeChatId !== null || task.activeDispatchId !== null) {
        links.push({
          chatId: task.activeChatId,
          dispatchId: task.activeDispatchId
        });
      }
    }

    const pulseMap =
      links.length > 0
        ? await this.#bridge.readExecutionPulses(links)
        : new Map<string, TaskExecutionPulse>();

    return tasks.map((task): TaskItemView => {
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

      return {
        ...task,
        effectiveStatus,
        effectiveNeedsMeReason,
        pulse,
        sessionDetached
      };
    });
  }

  #callerActorLabel(caller: TaskSpaceCaller): string {
    if (caller.mode === 'local_owner') return caller.actorLabel ?? 'human';
    return caller.actorLabel ?? caller.roleId ?? caller.chatId ?? 'agent';
  }

  #emitMutated(event: TaskSpaceMutationEvent): void {
    this.#onMutated?.(event);
  }
}

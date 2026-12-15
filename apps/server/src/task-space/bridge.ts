import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CatalogModuleError, type CatalogModule } from '@sidera/catalog';
import {
  ChatModuleError,
  type ChatInputView,
  type ChatModule,
  type ChatRecord,
  type ChatSummary
} from '@sidera/chat';

import {
  isExecutionPermissionMode,
  type ExecutionPermissionMode,
  type ModelSelection
} from '@sidera/runtime';

import { CliHttpError } from '../cli/auth.js';
import type { DispatchCoordinator, DispatchRecord } from '../cli/dispatch-coordinator.js';
import type { UiEventBus } from '../cli/ui-events.js';
import type { WorktreeManager } from '../cli/worktree-manager.js';
import { catalogErrorStatus } from '../routes/catalog.js';
import type { PinnedAuthorizedRoot } from '../workspace-inspector.js';
import type { WorkspaceRootRegistry } from '../workspace-root-registry.js';
import {
  PROJECT_DOC_CANDIDATES,
  TaskSpaceError,
  type ProjectIdentity,
  type TaskBridgeChatActivity,
  type TaskCompletedTurnsRead,
  type TaskConversationTurn,
  type TaskExecutionBridge,
  type TaskExecutionPulse,
  type TaskProposedRoleDraft,
  type TaskResolvedRole
} from './contracts.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SETTLED_TURN_STATUSES = new Set(['succeeded', 'failed', 'interrupted']);
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 2 * 1024 * 1024;

interface GitExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  return {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR !== undefined ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(process.env.SYSTEMROOT !== undefined ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    LC_ALL: 'C',
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1'
  };
}

function runSafeGit(cwd: string, args: readonly string[]): Promise<GitExecResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        ...args
      ],
      {
        cwd,
        shell: false,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: 'utf8',
        env: cleanGitEnv()
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const errCode = (error as { code?: unknown }).code;
        resolve({
          code: typeof errCode === 'number' ? errCode : 1,
          stdout,
          stderr
        });
      }
    );
  });
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function isPinnedRootStillValid(root: PinnedAuthorizedRoot): boolean {
  try {
    const lstat = lstatSync(root.canonicalPath);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return false;
    if (realpathSync(root.canonicalPath) !== root.canonicalPath) return false;
    const st = statSync(root.canonicalPath);
    return st.dev === root.dev && st.ino === root.ino;
  } catch {
    return false;
  }
}

function findMatchingPinnedRoot(
  canonicalCandidate: string,
  roots: readonly PinnedAuthorizedRoot[]
): PinnedAuthorizedRoot | undefined {
  let matched: PinnedAuthorizedRoot | undefined;
  let longest = -1;
  for (const root of roots) {
    if (!isPinnedRootStillValid(root)) continue;
    if (
      isWithinDirectory(root.canonicalPath, canonicalCandidate) &&
      root.canonicalPath.length > longest
    ) {
      matched = root;
      longest = root.canonicalPath.length;
    }
  }
  return matched;
}

function assertNoSymlinkSegments(baseRoot: string, targetPath: string): void {
  const rel = path.relative(baseRoot, targetPath);
  if (rel === '') return;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new TaskSpaceError(
      403,
      'project_not_authorized',
      'Project directory escaped authorized workspace root.'
    );
  }
  let cursor = baseRoot;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    if (seg.toLowerCase() === '.git') {
      throw new TaskSpaceError(
        403,
        'project_not_authorized',
        'Project directory cannot reference internal .git directories.'
      );
    }
    let st;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new TaskSpaceError(403, 'project_not_authorized', `Cannot inspect path '${cursor}'.`);
    }
    if (st.isSymbolicLink()) {
      throw new TaskSpaceError(
        403,
        'workspace_symlink_refused',
        `Project path traverses a symbolic link at '${cursor}'.`
      );
    }
  }
}

function parseFirstNonBareWorktreePath(porcelainZ: string): string | undefined {
  const tokens = porcelainZ.split('\0');
  let currentPath: string | undefined;
  let isBare = false;

  const commit = (): string | undefined => {
    const picked = currentPath !== undefined && !isBare ? currentPath : undefined;
    currentPath = undefined;
    isBare = false;
    return picked;
  };

  for (const token of tokens) {
    if (token === '') {
      const found = commit();
      if (found !== undefined) return found;
      continue;
    }
    if (token.startsWith('worktree ')) {
      const found = commit();
      if (found !== undefined) return found;
      currentPath = token.slice('worktree '.length);
    } else if (token === 'bare') {
      isBare = true;
    }
  }
  return commit();
}

function deterministicUuid(seed: string, purpose: string): string {
  const bytes = createHash('sha256').update(`${purpose}:${seed}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function truncateInline(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function mapExternalError(error: unknown): TaskSpaceError {
  if (error instanceof TaskSpaceError) return error;
  if (error instanceof CliHttpError) {
    return new TaskSpaceError(error.statusCode, error.code, error.message);
  }
  if (error instanceof ChatModuleError) {
    const statusMap: Readonly<Record<string, number>> = {
      chat_not_found: 404,
      role_not_found: 404,
      chat_archived: 409,
      chat_busy: 409,
      revision_conflict: 409,
      operation_conflict: 409,
      queue_paused: 409,
      invalid_request: 400
    };
    return new TaskSpaceError(statusMap[error.code] ?? 400, error.code, error.message);
  }
  if (error instanceof CatalogModuleError) {
    return new TaskSpaceError(catalogErrorStatus(error), error.code, error.message);
  }
  return new TaskSpaceError(
    500,
    'internal_error',
    error instanceof Error ? error.message : 'Unexpected bridge error.'
  );
}

export interface ServerTaskExecutionBridgeDeps {
  readonly chat: ChatModule;
  readonly catalog: CatalogModule;
  readonly dispatchCoordinator: DispatchCoordinator;
  readonly workspaceRoots: WorkspaceRootRegistry;
  readonly uiEvents: UiEventBus;
  readonly worktreeManager?: WorktreeManager;
  readonly summarizeConversation?: (input: {
    readonly chatId?: string;
    readonly title: string;
    readonly turns: readonly TaskConversationTurn[];
  }) => Promise<string | null | undefined>;
}

/**
 * Composition-seam adapter bridging `@sidera/chat`, `@sidera/catalog`,
 * `DispatchCoordinator`, and `WorkspaceRootRegistry` into the narrow
 * `TaskExecutionBridge` interface consumed by `TaskSpaceCoordinator`.
 */
export function createServerTaskExecutionBridge(
  deps: ServerTaskExecutionBridgeDeps
): TaskExecutionBridge {
  const { chat, catalog, dispatchCoordinator, workspaceRoots, uiEvents } = deps;

  return {
    async resolveProjectIdentity(directory: string): Promise<ProjectIdentity> {
      if (
        typeof directory !== 'string' ||
        directory === '' ||
        directory !== directory.trim() ||
        /[\0\r\n]/.test(directory)
      ) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          "'project' must be a clean absolute directory path."
        );
      }
      if (!path.isAbsolute(directory)) {
        throw new TaskSpaceError(400, 'invalid_request', "'project' must be an absolute path.");
      }

      const resolved = path.resolve(directory);
      let stat;
      try {
        stat = lstatSync(resolved);
      } catch {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Project directory '${resolved}' does not exist.`
        );
      }
      if (stat.isSymbolicLink()) {
        throw new TaskSpaceError(
          403,
          'workspace_symlink_refused',
          `Project path '${resolved}' cannot be a symbolic link.`
        );
      }
      if (!stat.isDirectory()) {
        throw new TaskSpaceError(
          400,
          'invalid_request',
          `Project path '${resolved}' must be a directory.`
        );
      }

      const canonical = realpathSync(resolved);
      if (path.dirname(canonical) === canonical) {
        throw new TaskSpaceError(403, 'invalid_request', 'Project path cannot be filesystem root.');
      }

      const authorizedRoots = workspaceRoots.getAuthorizedRoots();
      if (authorizedRoots.hasExplicitProjectRoots) {
        const matched = findMatchingPinnedRoot(canonical, authorizedRoots.pinnedRoots);
        if (matched === undefined) {
          throw new TaskSpaceError(
            403,
            'project_not_authorized',
            'Project directory is outside configured authorized workspace roots.'
          );
        }
        let prefixBase: string | undefined =
          matched.resolvedPath !== undefined && isWithinDirectory(matched.resolvedPath, resolved)
            ? matched.resolvedPath
            : isWithinDirectory(matched.canonicalPath, resolved)
              ? matched.canonicalPath
              : undefined;
        if (prefixBase === undefined) {
          let cursor = resolved;
          for (;;) {
            let realCursor: string | undefined;
            try {
              realCursor = realpathSync(cursor);
            } catch {
              realCursor = undefined;
            }
            if (realCursor === matched.canonicalPath) {
              if (lstatSync(cursor).isSymbolicLink()) {
                throw new TaskSpaceError(
                  403,
                  'workspace_symlink_refused',
                  `Project path traverses a symbolic link at '${cursor}'.`
                );
              }
              prefixBase = cursor;
              break;
            }
            const parent = path.dirname(cursor);
            if (parent === cursor) break;
            cursor = parent;
          }
        }
        if (prefixBase === undefined) {
          throw new TaskSpaceError(
            403,
            'workspace_symlink_refused',
            'Project path reaches authorized root only through a symbolic link.'
          );
        }
        assertNoSymlinkSegments(prefixBase, resolved);
      }

      const [topRes, commonRes, branchRes] = await Promise.all([
        runSafeGit(canonical, ['rev-parse', '--show-toplevel']),
        runSafeGit(canonical, ['rev-parse', '--git-common-dir']),
        runSafeGit(canonical, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      ]);

      const topRaw = topRes.stdout.trim();
      const commonRaw = commonRes.stdout.trim();
      if (topRes.code !== 0 || commonRes.code !== 0 || topRaw === '' || commonRaw === '') {
        return {
          projectKey: canonical,
          displayName: path.basename(canonical) || canonical,
          branch: null,
          isWorktree: false
        };
      }

      let topCanonical = canonical;
      let mainRoot = canonical;
      try {
        topCanonical = realpathSync(path.resolve(canonical, topRaw));
        const commonCanonical = realpathSync(path.resolve(canonical, commonRaw));
        if (path.basename(commonCanonical) === '.git') {
          mainRoot = path.dirname(commonCanonical);
        } else {
          const wtRes = await runSafeGit(topCanonical, ['worktree', 'list', '--porcelain', '-z']);
          const firstWt =
            wtRes.code === 0 ? parseFirstNonBareWorktreePath(wtRes.stdout) : undefined;
          mainRoot =
            firstWt !== undefined && existsSync(firstWt)
              ? realpathSync(path.resolve(firstWt))
              : topCanonical;
        }
      } catch {
        return {
          projectKey: canonical,
          displayName: path.basename(canonical) || canonical,
          branch: null,
          isWorktree: false
        };
      }

      const branch =
        branchRes.code === 0 && branchRes.stdout.trim() !== '' ? branchRes.stdout.trim() : null;
      return {
        projectKey: mainRoot,
        displayName: path.basename(mainRoot) || mainRoot,
        branch,
        isWorktree: topCanonical !== mainRoot
      };
    },

    async readExecutionPulses(
      links: readonly { readonly chatId?: string | null; readonly dispatchId?: string | null }[]
    ): Promise<ReadonlyMap<string, TaskExecutionPulse>> {
      const result = new Map<string, TaskExecutionPulse>();
      if (links.length === 0) return result;

      // Single O(1) batch read of all chats and dispatches (zero N+1 queries).
      const [allChats, allDispatches] = await Promise.all([
        chat.service.list({ includeArchived: true }),
        Promise.resolve(dispatchCoordinator.listDispatches())
      ]);

      const chatById = new Map<string, ChatSummary>();
      for (const summary of allChats) {
        chatById.set(summary.chatId, summary);
      }

      const dispatchById = new Map<string, DispatchRecord>();
      const dispatchByWorkerChatId = new Map<string, DispatchRecord>();
      for (const dispatch of allDispatches) {
        dispatchById.set(dispatch.dispatchId, dispatch);
        if (!dispatchByWorkerChatId.has(dispatch.workerChatId)) {
          dispatchByWorkerChatId.set(dispatch.workerChatId, dispatch);
        }
      }

      for (const link of links) {
        const rawDispatchById = link.dispatchId ? dispatchById.get(link.dispatchId) : undefined;
        const matchedById =
          rawDispatchById !== undefined &&
          (!link.chatId || rawDispatchById.workerChatId === link.chatId)
            ? rawDispatchById
            : undefined;
        const dispatch =
          matchedById ??
          (link.dispatchId === undefined && link.chatId
            ? dispatchByWorkerChatId.get(link.chatId)
            : undefined);
        const resolvedChatId = link.chatId ?? dispatch?.workerChatId ?? '';
        const summary = resolvedChatId !== '' ? chatById.get(resolvedChatId) : undefined;
        const exists = summary !== undefined;
        const archived = summary?.status === 'archived';

        let runState: TaskExecutionPulse['runState'] = 'idle';
        let pendingQuestion: TaskExecutionPulse['pendingQuestion'];

        if (
          dispatch?.status === 'waiting_answer' &&
          dispatch.pendingQuestionId !== null &&
          dispatch.pendingQuestion !== null
        ) {
          runState = 'waiting_answer';
          pendingQuestion = {
            dispatchId: dispatch.dispatchId,
            questionId: dispatch.pendingQuestionId,
            prompt: dispatch.pendingQuestion
          };
        } else if (summary?.currentExecutionId !== undefined) {
          runState = 'running';
        } else if (dispatch?.status === 'escalated' || summary?.queuePaused === true) {
          runState = 'paused_error';
        } else if (dispatch?.status === 'running') {
          runState = 'running';
        } else if (summary?.currentInputId !== undefined) {
          runState = 'queued';
        }

        const pulse: TaskExecutionPulse = {
          chatId: resolvedChatId,
          exists,
          archived,
          title: summary?.title ?? '',
          runState,
          sessionDetached: !exists || archived,
          ...(summary?.todoSummary === undefined
            ? {}
            : {
                todoSummary: {
                  completed: summary.todoSummary.completed,
                  total: summary.todoSummary.total,
                  ...(summary.todoSummary.activeText === undefined
                    ? {}
                    : { activeText: summary.todoSummary.activeText })
                }
              }),
          ...(pendingQuestion === undefined ? {} : { pendingQuestion })
        };

        if (link.chatId) {
          result.set(link.chatId, pulse);
        }
        if (link.dispatchId && (matchedById !== undefined || !link.chatId)) {
          result.set(link.dispatchId, pulse);
        }
      }

      return result;
    },

    async readCompletedTurns(chatId: string): Promise<TaskCompletedTurnsRead | null> {
      if (!UUID_PATTERN.test(chatId)) return null;
      let summary: ChatSummary;
      try {
        summary = await chat.service.read(chatId);
      } catch (error) {
        if (error instanceof ChatModuleError && error.code === 'chat_not_found') {
          return null;
        }
        throw mapExternalError(error);
      }

      const inputs: ChatInputView[] = [];
      let afterOrder = 0;
      for (let page = 0; page < 20; page += 1) {
        const batch = await chat.service.inputs(chatId, { afterOrder, limit: 200 });
        if (batch.length === 0) break;
        inputs.push(...batch);
        if (batch.length < 200) break;
        const lastOrder = batch[batch.length - 1]?.queueOrder;
        if (typeof lastOrder !== 'number' || lastOrder <= afterOrder) break;
        afterOrder = lastOrder;
      }

      const records: ChatRecord[] = [];
      let afterSeq = 0;
      for (let page = 0; page < 50; page += 1) {
        const res = await chat.service.records(chatId, afterSeq, 500);
        if (res.records.length === 0) break;
        records.push(...res.records);
        afterSeq = res.records[res.records.length - 1]!.sequence;
        if (!res.hasMore) break;
      }

      const deltaByExecution = new Map<string, string>();
      const terminalTextByExecution = new Map<string, string>();
      for (const rec of records) {
        if (rec.executionId === undefined) continue;
        if (rec.kind === 'reply.delta' && typeof rec.data.delta === 'string') {
          deltaByExecution.set(
            rec.executionId,
            (deltaByExecution.get(rec.executionId) ?? '') + rec.data.delta
          );
        } else if (rec.kind === 'terminal' && typeof rec.data.text === 'string') {
          terminalTextByExecution.set(rec.executionId, rec.data.text);
        }
      }

      const settledMessages = inputs
        .filter((i) => i.kind === 'message' && SETTLED_TURN_STATUSES.has(i.status))
        .sort((a, b) =>
          a.queueOrder === b.queueOrder
            ? a.createdAt.localeCompare(b.createdAt)
            : a.queueOrder - b.queueOrder
        );

      const turns: TaskConversationTurn[] = settledMessages.map((input, idx) => {
        const streamed =
          input.executionId !== undefined ? (deltaByExecution.get(input.executionId) ?? '') : '';
        const fallbackTerminal =
          input.executionId !== undefined
            ? (terminalTextByExecution.get(input.executionId) ?? '')
            : '';
        return {
          turnIndex: idx + 1,
          userText: input.text,
          assistantText: streamed.trim() !== '' ? streamed : fallbackTerminal,
          timestamp: input.createdAt
        };
      });

      return {
        title: summary.title,
        directory: summary.directory ?? null,
        parentChatId: summary.parentChatId ?? null,
        roleId: summary.roleId,
        archived: summary.status === 'archived',
        turns
      };
    },

    async summarizeConversationDraft(input): Promise<string> {
      if (deps.summarizeConversation !== undefined) {
        try {
          const custom = await deps.summarizeConversation(input);
          if (typeof custom === 'string' && custom.trim() !== '') {
            return custom.trim();
          }
        } catch {
          // Fall through to deterministic non-blocking extraction.
        }
      }

      if (input.turns.length === 0) {
        return `### ${input.title}\n\n（暂无已完结问答回合）`;
      }
      const recent = input.turns.slice(-5);
      const lines: string[] = [`### ${input.title}（共 ${input.turns.length} 轮对话摘要）`, ''];
      for (const turn of recent) {
        lines.push(`- **第 ${turn.turnIndex} 轮**`);
        if (turn.userText.trim() !== '') {
          lines.push(`  - 问：${truncateInline(turn.userText, 140)}`);
        }
        if (turn.assistantText.trim() !== '') {
          lines.push(`  - 答：${truncateInline(turn.assistantText, 240)}`);
        }
      }
      return lines.join('\n');
    },

    async deliverHandoffPrompt(input): Promise<{ readonly chatId: string; readonly inputId: string }> {
      try {
        let targetChatId: string | undefined;

        if (input.targetChatId) {
          let existing: ChatSummary | undefined;
          try {
            existing = await chat.service.read(input.targetChatId);
          } catch (error) {
            if (!(error instanceof ChatModuleError && error.code === 'chat_not_found')) {
              throw error;
            }
          }

          if (existing !== undefined && existing.status !== 'archived') {
            targetChatId = existing.chatId;
            if (existing.queuePaused) {
              await chat.service.resumeQueue(existing.chatId);
            }
          } else if (input.createIfMissing === undefined) {
            if (existing === undefined) {
              throw new TaskSpaceError(
                404,
                'chat_not_found',
                `Target chat '${input.targetChatId}' was not found.`
              );
            }
            throw new TaskSpaceError(
              409,
              'chat_archived',
              `Target chat '${input.targetChatId}' is archived.`
            );
          }
        }

        if (targetChatId === undefined) {
          if (input.createIfMissing === undefined) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              'deliverHandoffPrompt requires targetChatId or createIfMissing.'
            );
          }
          const created = await chat.service.create({
            roleId: input.createIfMissing.roleId,
            ...(input.createIfMissing.directory === undefined
              ? {}
              : { directory: input.createIfMissing.directory }),
            title: input.createIfMissing.title,
            titleSource: 'explicit',
            ...(input.createIfMissing.topic === undefined
              ? {}
              : { topic: input.createIfMissing.topic }),
            ...(input.createIfMissing.subtopic === undefined
              ? {}
              : { subtopic: input.createIfMissing.subtopic }),
            ...(input.createIfMissing.parentChatId === undefined
              ? {}
              : { parentChatId: input.createIfMissing.parentChatId })
          });
          if (
            input.createIfMissing.orchestrationDepth !== undefined &&
            input.createIfMissing.orchestrationDepth > 0
          ) {
            dispatchCoordinator.recordChatDepth(
              created.chatId,
              input.createIfMissing.orchestrationDepth
            );
          }
          targetChatId = created.chatId;
        }

        const inputId =
          input.operationId !== undefined
            ? deterministicUuid(input.operationId, `task-handoff:${targetChatId}`)
            : randomUUID();
        await chat.service.submit(targetChatId, {
          inputId,
          kind: 'message',
          text: input.prompt
        });
        uiEvents.publish({ type: 'chats.changed', chatId: targetChatId, reason: 'task_handoff' });
        return { chatId: targetChatId, inputId };
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async createEmptyTargetChat(input): Promise<{ readonly chatId: string }> {
      try {
        const created = await chat.service.create({
          roleId: input.roleId,
          ...(input.directory === undefined ? {} : { directory: input.directory }),
          title: input.title,
          titleSource: 'explicit',
          ...(input.topic === undefined ? {} : { topic: input.topic }),
          ...(input.subtopic === undefined ? {} : { subtopic: input.subtopic }),
          ...(input.parentChatId === undefined ? {} : { parentChatId: input.parentChatId })
        });
        uiEvents.publish({
          type: 'chats.changed',
          chatId: created.chatId,
          reason: 'task_share_stage'
        });
        return { chatId: created.chatId };
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async replyPendingQuestion(input): Promise<void> {
      try {
        let questionId = input.questionId;
        if (!questionId) {
          const dispatch = dispatchCoordinator.getDispatch(input.dispatchId);
          questionId = dispatch?.pendingQuestionId ?? undefined;
        }
        if (!questionId) {
          throw new TaskSpaceError(
            409,
            'no_pending_question',
            `Dispatch '${input.dispatchId}' does not have an unanswered question.`
          );
        }
        await dispatchCoordinator.replyToQuestion({
          callerMode: input.callerMode ?? 'local_owner',
          ...(input.callerChatId === undefined ? {} : { callerChatId: input.callerChatId }),
          questionId,
          body: input.answer,
          ...(input.operationId === undefined ? {} : { operationId: input.operationId })
        });
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async resolveRole(roleRef: string): Promise<TaskResolvedRole | null> {
      const key = roleRef.trim();
      if (key === '') return null;
      if (UUID_PATTERN.test(key)) {
        try {
          const role = await catalog.service.getRole({ roleId: key });
          return {
            roleId: role.roleId,
            name: role.name,
            archived: role.archived,
            permissionMode: role.permissionMode ?? null,
            avatar: role.avatar ?? null,
            studioAuthority: role.studioAuthority === true
          };
        } catch {
          return null;
        }
      }
      const allRoles = await catalog.service.listRoles({ includeArchived: true });
      const active = allRoles.filter((r) => !r.archived);
      const exactActive = active.filter((r) => r.name === key);
      const ciActive =
        exactActive.length > 0
          ? exactActive
          : active.filter((r) => r.name.toLowerCase() === key.toLowerCase());
      const candidates =
        ciActive.length > 0
          ? ciActive
          : allRoles.filter((r) => r.name.toLowerCase() === key.toLowerCase());
      if (candidates.length === 0) return null;
      if (candidates.length > 1) {
        const desc = candidates.map((c) => `${c.name} (${c.roleId})`).join(', ');
        throw new TaskSpaceError(
          409,
          'ambiguous_role_name',
          `Multiple roles match '${key}': ${desc}. Specify an exact roleId UUID.`
        );
      }
      const picked = candidates[0]!;
      return {
        roleId: picked.roleId,
        name: picked.name,
        archived: picked.archived,
        permissionMode: picked.permissionMode ?? null,
        avatar: picked.avatar ?? null,
        studioAuthority: picked.studioAuthority === true
      };
    },

    async listAllRoles(): Promise<readonly TaskResolvedRole[]> {
      const roles = await catalog.service.listRoles({ includeArchived: true });
      return roles.map((role) => ({
        roleId: role.roleId,
        name: role.name,
        archived: role.archived,
        permissionMode: role.permissionMode ?? null,
        avatar: role.avatar ?? null,
        studioAuthority: role.studioAuthority === true
      }));
    },

    async listProjectActivity(
      projectKey: string,
      extraChatIds: readonly string[] = []
    ): Promise<readonly TaskBridgeChatActivity[]> {
      const [allChats, allDispatches, bindings] = await Promise.all([
        chat.service.list({ includeArchived: true }),
        Promise.resolve(dispatchCoordinator.listDispatches()),
        Promise.resolve(dispatchCoordinator.listPeerBranchBindings({ repoRoot: projectKey }))
      ]);
      const chatById = new Map<string, ChatSummary>();
      for (const summary of allChats) {
        chatById.set(summary.chatId, summary);
      }

      const computeRunState = (
        summary: ChatSummary | undefined,
        dispatch: DispatchRecord | undefined
      ): TaskBridgeChatActivity['runState'] => {
        if (summary === undefined || summary.status === 'archived') {
          return 'idle';
        }
        if (
          dispatch?.status === 'waiting_answer' &&
          dispatch.pendingQuestionId !== null &&
          dispatch.pendingQuestion !== null
        ) {
          return 'waiting_answer';
        }
        if (summary.currentExecutionId !== undefined) return 'running';
        if (dispatch?.status === 'escalated' || summary.queuePaused === true) {
          return 'paused_error';
        }
        if (dispatch?.status === 'running') return 'running';
        if (summary.currentInputId !== undefined) return 'queued';
        return 'idle';
      };

      const activities: TaskBridgeChatActivity[] = [];
      const seenExtra = new Set<string>();
      const repoPrefix = `${projectKey}${path.sep}`;

      for (const dispatch of allDispatches) {
        const matchesRepo =
          dispatch.repoRoot === projectKey ||
          dispatch.worktreePath === projectKey ||
          dispatch.worktreePath.startsWith(repoPrefix);
        if (!matchesRepo) continue;
        const summary = chatById.get(dispatch.workerChatId);
        if (summary === undefined) continue;
        seenExtra.add(summary.chatId);
        const isArchived = summary.status === 'archived';
        const isReviewDispatch =
          dispatch.title.startsWith('[CodeReview]') ||
          dispatch.title.startsWith('[QA Verify]') ||
          summary.settings.permissionMode === 'plan';
        activities.push({
          chatId: summary.chatId,
          roleId: summary.roleId,
          title: summary.title,
          directory: dispatch.worktreePath || summary.directory || null,
          branch: dispatch.branch ?? null,
          archived: isArchived,
          runState: computeRunState(summary, dispatch),
          updatedAt: summary.updatedAt > dispatch.updatedAt ? summary.updatedAt : dispatch.updatedAt,
          source: 'dispatch',
          dispatchId: dispatch.dispatchId,
          dispatchStatus: dispatch.status,
          dispatchTitle: dispatch.title,
          hasPendingQuestion:
            !isArchived &&
            dispatch.status === 'waiting_answer' &&
            dispatch.pendingQuestionId !== null &&
            dispatch.pendingQuestion !== null,
          isReviewDispatch
        });
      }

      for (const binding of bindings) {
        const summary = chatById.get(binding.chatId);
        if (summary === undefined) continue;
        seenExtra.add(summary.chatId);
        activities.push({
          chatId: summary.chatId,
          roleId: summary.roleId,
          title: summary.title,
          directory: binding.worktreePath ?? summary.directory ?? null,
          branch: binding.branch,
          archived: summary.status === 'archived',
          runState: computeRunState(summary, undefined),
          updatedAt: summary.updatedAt > binding.updatedAt ? summary.updatedAt : binding.updatedAt,
          source: 'peer_binding'
        });
      }

      for (const chatId of extraChatIds) {
        if (seenExtra.has(chatId)) continue;
        const summary = chatById.get(chatId);
        if (summary === undefined) continue;
        seenExtra.add(chatId);
        activities.push({
          chatId: summary.chatId,
          roleId: summary.roleId,
          title: summary.title,
          directory: summary.directory ?? null,
          branch: null,
          archived: summary.status === 'archived',
          runState: computeRunState(summary, undefined),
          updatedAt: summary.updatedAt,
          source: 'task'
        });
      }

      return activities;
    },

    async archiveEphemeralRoles(roleIds: readonly string[]): Promise<void> {
      const unique = [...new Set(roleIds.filter((id) => id.trim() !== ''))];
      for (const roleId of unique) {
        try {
          const role = await catalog.service.getRole({ roleId });
          if (role.archived) continue;
          await catalog.service.archiveRole(role.roleId, role.revision);
          uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: role.roleId });
        } catch {
          // Best-effort idempotent archival when role is missing or already archived.
        }
      }
    },

    async unarchiveRole(roleId: string): Promise<boolean> {
      let role;
      try {
        role = await catalog.service.getRole({ roleId });
      } catch (error) {
        if (error instanceof CatalogModuleError && error.code === 'role_not_found') {
          return false;
        }
        throw mapExternalError(error);
      }
      if (!role.archived) return true;
      if (catalog.service.unarchiveRole === undefined) {
        throw new TaskSpaceError(
          503,
          'catalog_unavailable',
          'Role unarchive is not supported by this catalog service.'
        );
      }
      try {
        await catalog.service.unarchiveRole(role.roleId, role.revision);
        uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: role.roleId });
        return true;
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async createProposedRole(spec: TaskProposedRoleDraft): Promise<TaskResolvedRole> {
      try {
        const presetDefaults: Readonly<
          Record<
            NonNullable<TaskProposedRoleDraft['preset']>,
            {
              readonly avatar: string;
              readonly permissionMode?: ExecutionPermissionMode;
              readonly studioAuthority: boolean;
              readonly description: string;
            }
          >
        > = {
          manager: { avatar: 'pixel:manager', permissionMode: 'full-access', studioAuthority: true, description: '统筹项目需求与团队协作' },
          coder: { avatar: 'pixel:coder', permissionMode: 'full-access', studioAuthority: false, description: '按有界计划编写代码与测试' },
          designer: { avatar: 'pixel:designer', permissionMode: 'full-access', studioAuthority: false, description: '负责界面视觉层级与交互设计' },
          reviewer: { avatar: 'pixel:reviewer', permissionMode: 'plan', studioAuthority: false, description: '只读独立代码审查' },
          qa: { avatar: 'pixel:qa', permissionMode: 'full-access', studioAuthority: false, description: '独立测试与黑盒核验' },
          assistant: { avatar: 'pixel:assistant', studioAuthority: false, description: '轻量通用问答与整理助手' }
        };
        const preset = spec.preset !== undefined ? presetDefaults[spec.preset] : undefined;

        let model: ModelSelection | undefined;
        if (spec.model !== undefined && spec.model.trim() !== '') {
          const trimmed = spec.model.trim();
          const slash = trimmed.indexOf('/');
          if (slash <= 0 || slash === trimmed.length - 1) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              `Proposed role '${spec.name}' model must be '<providerId>/<modelId>'.`
            );
          }
          model = { providerId: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
        }
        const thinking =
          spec.thinking !== undefined && spec.thinking.trim() !== ''
            ? { variant: spec.thinking.trim() }
            : undefined;
        let permissionMode: ExecutionPermissionMode | undefined = preset?.permissionMode;
        if (spec.permissionMode !== undefined) {
          if (!isExecutionPermissionMode(spec.permissionMode)) {
            throw new TaskSpaceError(
              400,
              'invalid_request',
              `Proposed role '${spec.name}' has invalid permissionMode '${spec.permissionMode}'.`
            );
          }
          permissionMode = spec.permissionMode;
        }

        let runtimeConfigId: string | undefined;
        if (spec.runtimeKind !== undefined && spec.runtimeKind.trim() !== '') {
          const rawKind = spec.runtimeKind.trim();
          const configs = await catalog.service.listRuntimeConfigs({ includeArchived: false });
          if (UUID_PATTERN.test(rawKind)) {
            const matched = configs.find(
              (c) => c.runtimeConfigId === rawKind || c.runtimeId === rawKind
            );
            runtimeConfigId = matched?.runtimeConfigId;
          } else {
            const lower = rawKind.toLowerCase();
            const matched = configs.find(
              (c) =>
                c.model?.providerId.toLowerCase() === lower ||
                c.name.toLowerCase().includes(lower)
            );
            runtimeConfigId = matched?.runtimeConfigId;
          }
        }

        const created = await catalog.service.createRole({
          name: spec.name,
          ...(spec.description !== undefined
            ? { description: spec.description }
            : preset !== undefined
              ? { description: preset.description }
              : {}),
          ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
          ...(spec.avatar !== undefined
            ? { avatar: spec.avatar }
            : preset !== undefined
              ? { avatar: preset.avatar }
              : {}),
          ...(preset !== undefined ? { studioAuthority: preset.studioAuthority } : {}),
          ...(runtimeConfigId !== undefined ? { runtimeConfigId } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(thinking !== undefined ? { thinking } : {}),
          ...(permissionMode !== undefined ? { permissionMode } : {})
        });
        uiEvents.publish({ type: 'catalog.changed', resource: 'roles', resourceId: created.roleId });
        return {
          roleId: created.roleId,
          name: created.name,
          archived: created.archived,
          permissionMode: created.permissionMode ?? null,
          avatar: created.avatar ?? null,
          studioAuthority: created.studioAuthority === true
        };
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async releaseCleanBranchWorktree(
      repoRoot: string,
      branch: string
    ): Promise<{ readonly released: boolean; readonly reason?: string }> {
      if (deps.worktreeManager === undefined) {
        return { released: false, reason: 'unavailable' };
      }
      try {
        const res = await deps.worktreeManager.releaseCleanBranchWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          repoRoot,
          branch
        });
        return res.released ? { released: true } : { released: false, reason: res.reason };
      } catch {
        return { released: false, reason: 'release_failed' };
      }
    },

    async detectProjectDocs(projectKey: string): Promise<readonly string[]> {
      try {
        const rootStat = lstatSync(projectKey);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
      } catch {
        return [];
      }
      const detected: string[] = [];
      for (const candidate of PROJECT_DOC_CANDIDATES) {
        const fullPath = path.join(projectKey, candidate);
        try {
          const st = lstatSync(fullPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            detected.push(candidate);
          }
        } catch {
          // Candidate doc does not exist; skip silently.
        }
      }
      return detected;
    },

    async provisionWorktree(input): Promise<{ readonly worktreePath: string; readonly branch: string }> {
      if (deps.worktreeManager === undefined) {
        throw new TaskSpaceError(
          501,
          'not_supported',
          'Worktree provisioning is not available in this server configuration.'
        );
      }
      try {
        const callerDepth = input.caller?.orchestrationDepth ?? 0;
        const worktreeCaller =
          input.caller?.mode === 'agent_session' && input.caller.chatId !== undefined
            ? {
                mode: 'agent_session' as const,
                chatId: input.caller.chatId,
                ...(input.caller.roleId === undefined ? {} : { roleId: input.caller.roleId }),
                ...(input.caller.workspaceDirectory != null
                  ? { workspaceDirectory: input.caller.workspaceDirectory }
                  : {}),
                orchestrationDepth: callerDepth,
                issuedAt: Date.now()
              }
            : { mode: 'local_owner' as const, orchestrationDepth: 0 as const };

        const created = await deps.worktreeManager.createWorktree({
          caller: worktreeCaller,
          repo: input.repoDir,
          name: input.slug,
          ...(input.branch === undefined ? {} : { branch: input.branch }),
          ...(input.baseRef === undefined ? {} : { base: input.baseRef }),
          defaultBranchPrefix: 'feat'
        });
        return {
          worktreePath: created.path,
          branch: created.branch ?? input.branch ?? ''
        };
      } catch (error) {
        throw mapExternalError(error);
      }
    },

    async rollbackProvisionedWorktree(repoDir: string, worktreePath: string): Promise<void> {
      if (deps.worktreeManager === undefined) return;
      await deps.worktreeManager.rollbackCreatedWorktree(repoDir, worktreePath);
    },

    async inspectWorktreeHead(worktreePath: string): Promise<string | null> {
      try {
        const st = lstatSync(worktreePath);
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } catch {
        return null;
      }
      const res = await runSafeGit(worktreePath, ['rev-parse', '--short=12', 'HEAD']);
      if (res.code !== 0) return null;
      const sha = res.stdout.trim();
      return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
    }
  };
}

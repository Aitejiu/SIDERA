import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type Database from 'better-sqlite3';

import {
  ChatModuleError,
  type ChatInputView,
  type ChatModule,
  type ChatSummary
} from '@sidera/chat';

import type { ModuleMigration } from '../storage/database.js';
import { CliHttpError, type CliAuthManager } from './auth.js';
import type { UiEventBus } from './ui-events.js';
import { isChatTurnSettled } from './worktree-manager.js';

export const SERVER_CLI_MIGRATIONS: readonly ModuleMigration[] = [
  {
    id: '0001-cli-dispatches',
    statements: [
      `CREATE TABLE IF NOT EXISTS server_cli_dispatches (
        dispatch_id TEXT PRIMARY KEY,
        parent_chat_id TEXT NOT NULL,
        worker_chat_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        spec TEXT NOT NULL,
        repo_root TEXT,
        worktree_path TEXT NOT NULL,
        branch TEXT,
        managed_worktree INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        summary TEXT,
        report_path TEXT,
        pending_question_id TEXT UNIQUE,
        pending_question TEXT,
        escalation_reason TEXT,
        active_input_id TEXT,
        pending_wakeup INTEGER NOT NULL DEFAULT 0,
        last_event_kind TEXT,
        wakeup_seq INTEGER NOT NULL DEFAULT 0,
        events_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_parent
        ON server_cli_dispatches (parent_chat_id, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_worker
        ON server_cli_dispatches (worker_chat_id);`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_question
        ON server_cli_dispatches (pending_question_id);`,
      `CREATE TABLE IF NOT EXISTS server_cli_chat_depths (
        chat_id TEXT PRIMARY KEY,
        orchestration_depth INTEGER NOT NULL,
        dispatch_id TEXT,
        created_at TEXT NOT NULL
      );`
    ]
  },
  {
    id: '0002-cli-dispatch-wakeup-batch',
    statements: [
      `ALTER TABLE server_cli_dispatches ADD COLUMN wakeup_input_id TEXT;`,
      `ALTER TABLE server_cli_dispatches ADD COLUMN wakeup_batch_seq INTEGER;`
    ]
  },
  {
    id: '0003-cli-peer-sessions',
    statements: [
      `CREATE TABLE server_cli_dispatches_v3 (
        dispatch_id TEXT PRIMARY KEY,
        parent_chat_id TEXT NOT NULL,
        worker_chat_id TEXT NOT NULL,
        title TEXT NOT NULL,
        spec TEXT NOT NULL,
        repo_root TEXT,
        worktree_path TEXT NOT NULL,
        branch TEXT,
        managed_worktree INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        summary TEXT,
        report_path TEXT,
        pending_question_id TEXT UNIQUE,
        pending_question TEXT,
        escalation_reason TEXT,
        active_input_id TEXT,
        pending_wakeup INTEGER NOT NULL DEFAULT 0,
        last_event_kind TEXT,
        wakeup_seq INTEGER NOT NULL DEFAULT 0,
        events_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        wakeup_input_id TEXT,
        wakeup_batch_seq INTEGER
      );`,
      `INSERT INTO server_cli_dispatches_v3 (
        dispatch_id, parent_chat_id, worker_chat_id, title, spec,
        repo_root, worktree_path, branch, managed_worktree,
        status, summary, report_path, pending_question_id, pending_question,
        escalation_reason, active_input_id, pending_wakeup, last_event_kind,
        wakeup_seq, events_json, created_at, updated_at, wakeup_input_id, wakeup_batch_seq
      )
      SELECT
        dispatch_id, parent_chat_id, worker_chat_id, title, spec,
        repo_root, worktree_path, branch, managed_worktree,
        status, summary, report_path, pending_question_id, pending_question,
        escalation_reason, active_input_id, pending_wakeup, last_event_kind,
        wakeup_seq, events_json, created_at, updated_at, wakeup_input_id, wakeup_batch_seq
      FROM server_cli_dispatches;`,
      `DROP TABLE server_cli_dispatches;`,
      `ALTER TABLE server_cli_dispatches_v3 RENAME TO server_cli_dispatches;`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_parent
        ON server_cli_dispatches (parent_chat_id, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_worker
        ON server_cli_dispatches (worker_chat_id, created_at DESC);`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_server_cli_dispatches_worker_inflight
        ON server_cli_dispatches (worker_chat_id)
        WHERE status IN ('running', 'waiting_answer');`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_question
        ON server_cli_dispatches (pending_question_id);`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_dispatches_branch
        ON server_cli_dispatches (repo_root, branch);`,
      `CREATE TABLE IF NOT EXISTS server_cli_peer_branch_bindings (
        chat_id TEXT PRIMARY KEY,
        repo_root TEXT NOT NULL,
        branch TEXT NOT NULL,
        subtopic TEXT,
        worktree_path TEXT,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_peer_branch_lookup
        ON server_cli_peer_branch_bindings (repo_root, branch);`
    ]
  }
];

export type DispatchStatus = 'running' | 'waiting_answer' | 'done' | 'escalated' | 'stopped';

export const DISPATCH_STALL_THRESHOLD_MS = 180_000;
const MAX_AUTO_READONLY_SUMMARY_CHARS = 4_000;

export interface DispatchEventEntry {
  readonly kind: string;
  readonly at: string;
  readonly summary?: string;
  readonly completionMode?: 'explicit' | 'auto_readonly_turn';
  readonly reportPath?: string;
  readonly questionId?: string;
  readonly question?: string;
  readonly reply?: string;
  readonly body?: string;
  readonly escalationReason?: string;
  readonly inputId?: string;
}

export interface DispatchRecord {
  readonly dispatchId: string;
  readonly parentChatId: string;
  readonly workerChatId: string;
  readonly subtaskChatId: string;
  readonly title: string;
  readonly spec: string;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly managedWorktree: boolean;
  readonly status: DispatchStatus;
  readonly summary: string | null;
  readonly reportPath: string | null;
  readonly pendingQuestionId: string | null;
  readonly pendingQuestion: string | null;
  readonly escalationReason: string | null;
  readonly activeInputId: string | null;
  readonly pendingWakeup: boolean;
  readonly lastEventKind: string | null;
  readonly wakeupSeq: number;
  readonly events: readonly DispatchEventEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DispatchWithActivity extends DispatchRecord {
  readonly lastActivityAt: string;
  readonly stalled: boolean;
}

export interface PeerBranchBinding {
  readonly chatId: string;
  readonly repoRoot: string;
  readonly branch: string;
  readonly subtopic: string | null;
  readonly worktreePath: string | null;
  readonly updatedAt: string;
}

interface SqlitePeerBranchBindingRow {
  readonly chat_id: string;
  readonly repo_root: string;
  readonly branch: string;
  readonly subtopic: string | null;
  readonly worktree_path: string | null;
  readonly updated_at: string;
}

interface SqliteDispatchRow {
  readonly dispatch_id: string;
  readonly parent_chat_id: string;
  readonly worker_chat_id: string;
  readonly title: string;
  readonly spec: string;
  readonly repo_root: string | null;
  readonly worktree_path: string;
  readonly branch: string | null;
  readonly managed_worktree: number;
  readonly status: string;
  readonly summary: string | null;
  readonly report_path: string | null;
  readonly pending_question_id: string | null;
  readonly pending_question: string | null;
  readonly escalation_reason: string | null;
  readonly active_input_id: string | null;
  readonly pending_wakeup: number;
  readonly last_event_kind: string | null;
  readonly wakeup_seq: number;
  readonly wakeup_input_id: string | null;
  readonly wakeup_batch_seq: number | null;
  readonly events_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SqliteChatDepthRow {
  readonly chat_id: string;
  readonly orchestration_depth: number;
  readonly dispatch_id: string | null;
}

const TERMINAL_INPUT_STATUSES = new Set([
  'succeeded',
  'failed',
  'interrupted',
  'rejected',
  'withdrawn',
  'unknown'
]);

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function deterministicUuid(seed: string, purpose: string): string {
  const bytes = createHash('sha256').update(`${purpose}:${seed}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function truncateBounded(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function formatIndentedValue(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n/g, '\n    ');
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeWakeupEnvelopeBody(body: string): string {
  return body.replace(/<\/sidera_dispatch_wakeup\s*>/gi, '&lt;/sidera_dispatch_wakeup&gt;');
}

const UNSETTLED_QUEUED_INPUT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'queued',
  'submitted'
]);

function isAutoReadonlyCompletion(dispatch: DispatchRecord): boolean {
  for (let i = dispatch.events.length - 1; i >= 0; i -= 1) {
    const ev = dispatch.events[i]!;
    if (ev.kind === 'done') return ev.completionMode === 'auto_readonly_turn';
  }
  return false;
}

function pickNewerIso(current: string | undefined, candidate: string | undefined): string | undefined {
  if (candidate === undefined) return current;
  if (current === undefined) return candidate;
  const curMs = Date.parse(current);
  const candMs = Date.parse(candidate);
  if (!Number.isFinite(candMs)) return current;
  if (!Number.isFinite(curMs)) return candidate;
  return candMs >= curMs ? candidate : current;
}

function parseEventsJson(raw: string): readonly DispatchEventEntry[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as DispatchEventEntry[]) : [];
  } catch {
    return [];
  }
}

function mapDispatchRow(row: SqliteDispatchRow): DispatchRecord {
  return {
    dispatchId: row.dispatch_id,
    parentChatId: row.parent_chat_id,
    workerChatId: row.worker_chat_id,
    subtaskChatId: row.worker_chat_id,
    title: row.title,
    spec: row.spec,
    repoRoot: row.repo_root,
    worktreePath: row.worktree_path,
    branch: row.branch,
    managedWorktree: row.managed_worktree === 1,
    status: row.status as DispatchStatus,
    summary: row.summary,
    reportPath: row.report_path,
    pendingQuestionId: row.pending_question_id,
    pendingQuestion: row.pending_question,
    escalationReason: row.escalation_reason,
    activeInputId: row.active_input_id,
    pendingWakeup: row.pending_wakeup === 1,
    lastEventKind: row.last_event_kind,
    wakeupSeq: row.wakeup_seq,
    events: parseEventsJson(row.events_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function buildWorkerPreamble(input: {
  readonly dispatchId: string;
  readonly title: string;
  readonly topic?: string;
  readonly subtopic?: string;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly spec: string;
  readonly task?: {
    readonly taskId: string;
    readonly title: string;
    readonly goalSummary?: string;
  };
  readonly projectConventionsMarkdown?: string | null;
}): string {
  const branchText = input.branch ?? 'detached';
  const lines: string[] = [
    '[SIDERA Supervised Subtask Dispatch]',
    `- Dispatch ID: ${input.dispatchId}`,
    `- Title: ${input.title}`,
    ...(input.task === undefined ? [] : [`- Task ID: ${input.task.taskId}`, `- Task Title: ${input.task.title}`]),
    ...(input.topic === undefined ? [] : [`- Topic: ${input.topic}`]),
    ...(input.subtopic === undefined ? [] : [`- Subtopic: ${input.subtopic}`]),
    `- Workspace: ${input.worktreePath} (branch: ${branchText})`,
    '- CLI Executable: "$SIDERA_CLI" (already authenticated for this worker session)',
    '- Orchestration Host: SIDERA built-in multi-agent runtime. Use "$SIDERA_CLI" exclusively for task/worktree/dispatch callbacks (ignore external Herdr/hc scripts in repo docs).',
    '',
    'Execution Contract:',
    '1. Work strictly inside your assigned workspace directory above. Do NOT spawn sub-agents or worktrees.',
    '2. When your assigned task is complete and verified, run:',
    '   "$SIDERA_CLI" dispatch done --summary "<concise result & verification summary>" [--report-file <path>] --json',
    '   and then end your turn immediately.',
    '3. If you hit a genuine blocker or need a decision from the coordinator, run:',
    '   "$SIDERA_CLI" dispatch ask --question "<specific question & options>" --json',
    '   and then end your turn immediately (do NOT poll or sleep; the coordinator\'s reply will wake your session automatically).'
  ];

  if (
    typeof input.projectConventionsMarkdown === 'string' &&
    input.projectConventionsMarkdown.trim() !== ''
  ) {
    lines.push('', '## Project Collaboration Conventions', '', input.projectConventionsMarkdown.trim());
  }

  if (input.task?.goalSummary !== undefined && input.task.goalSummary.trim() !== '') {
    lines.push('', '## Linked Task Goal', '', input.task.goalSummary.trim());
  }

  lines.push('', '---', '## Task Specification', '', input.spec);
  return lines.join('\n');
}

function resolveUncanonicalizedWorktreeBase(
  worktreePath: string,
  realWorktree: string,
  candidate: string
): string | undefined {
  if (isWithinDirectory(worktreePath, candidate)) {
    return worktreePath;
  }
  if (isWithinDirectory(realWorktree, candidate)) {
    return realWorktree;
  }
  let cursor = path.dirname(candidate);
  for (;;) {
    let realCursor: string | undefined;
    try {
      realCursor = realpathSync(cursor);
    } catch {
      realCursor = undefined;
    }
    if (realCursor === realWorktree) {
      let st;
      try {
        st = lstatSync(cursor);
      } catch {
        return undefined;
      }
      if (st.isSymbolicLink()) {
        throw new CliHttpError(
          403,
          'workspace_symlink_refused',
          'Report file path cannot traverse symbolic links.'
        );
      }
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function assertNoSymlinkSegmentsFromBase(baseRoot: string, candidate: string): void {
  const relSegs = path.relative(baseRoot, candidate).split(path.sep).filter(Boolean);
  let cursor = baseRoot;
  for (const seg of relSegs) {
    cursor = path.join(cursor, seg);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw new CliHttpError(
        403,
        'workspace_symlink_refused',
        'Report file path cannot traverse symbolic links.'
      );
    }
  }
}

function resolveSafeReportFile(worktreePath: string, rawReportFile: string): string {
  const trimmed = rawReportFile.trim();
  if (trimmed === '' || /[\0\r\n]/.test(trimmed)) {
    throw new CliHttpError(400, 'invalid_request', "'reportFile' must be a valid relative or workspace path.");
  }
  let realWorktree: string;
  try {
    realWorktree = realpathSync(worktreePath);
  } catch {
    throw new CliHttpError(400, 'invalid_request', 'Worker worktree directory no longer exists.');
  }
  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(worktreePath, trimmed);
  if (!path.isAbsolute(trimmed) && !isWithinDirectory(worktreePath, candidate)) {
    throw new CliHttpError(
      403,
      'cli_caller_scope_denied',
      'Report file path cannot escape the worker worktree directory.'
    );
  }

  const candidateBase = resolveUncanonicalizedWorktreeBase(worktreePath, realWorktree, candidate);
  if (candidateBase !== undefined) {
    assertNoSymlinkSegmentsFromBase(candidateBase, candidate);
  }

  let lstat;
  try {
    lstat = lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new CliHttpError(400, 'invalid_request', `Report file '${trimmed}' does not exist.`);
    }
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new CliHttpError(
      403,
      'workspace_symlink_refused',
      'Report file must be a regular non-symlink file inside the worker worktree.'
    );
  }
  const canonicalPath = realpathSync(candidate);
  if (!isWithinDirectory(realWorktree, canonicalPath)) {
    throw new CliHttpError(
      403,
      'cli_caller_scope_denied',
      'Report file path cannot escape the worker worktree directory.'
    );
  }
  if (candidateBase === undefined) {
    throw new CliHttpError(
      403,
      'workspace_symlink_refused',
      'Report file path reaches worktree only through a symbolic link.'
    );
  }
  const fd = openSync(canonicalPath, 'r');
  closeSync(fd);
  return canonicalPath;
}

export interface DispatchLifecycleEvent {
  readonly kind: 'done' | 'ask' | 'reply' | 'escalated' | 'stopped';
  readonly dispatch: DispatchRecord;
}

export interface DispatchCoordinatorOptions {
  readonly db: Database.Database;
  readonly chat: ChatModule;
  readonly cliAuth: CliAuthManager;
  readonly uiEvents: UiEventBus;
  readonly quietWindowMs?: number;
  readonly maxCoalesceWindowMs?: number;
  readonly now?: () => number;
  readonly isWorktreeRemovalInProgress?: (directory: string | undefined) => boolean;
  readonly resolveProjectConventions?: (worktreePath: string) => Promise<string | null>;
  readonly onDispatchEvent?: (event: DispatchLifecycleEvent) => void | Promise<void>;
}

interface WorkerEvaluationState {
  busy: boolean;
  rerun: boolean;
  unsubscribe?: () => void;
}

interface ParentCoalesceState {
  timer?: ReturnType<typeof setTimeout>;
  firstEventAtMs?: number;
  flushing: boolean;
  flushRequestedAfter: boolean;
  consecutiveFailures: number;
}

/**
 * Coordinates supervised worker dispatches, persists state in `server_cli_dispatches`,
 * escalates unexpected worker turn terminations, and coalesces parent wakeups across a
 * 2-second quiet window without polling loops.
 */
export class DispatchCoordinator {
  readonly #db: Database.Database;
  readonly #chat: ChatModule;
  readonly #cliAuth: CliAuthManager;
  readonly #uiEvents: UiEventBus;
  readonly #quietWindowMs: number;
  readonly #maxCoalesceWindowMs: number;
  readonly #now: () => number;
  readonly #workerStates = new Map<string, WorkerEvaluationState>();
  readonly #lastActivityAtByWorker = new Map<string, string>();
  readonly #parentStates = new Map<string, ParentCoalesceState>();
  readonly #dispatchLocks = new Map<string, Promise<void>>();
  #isWorktreeRemovalInProgress?: (directory: string | undefined) => boolean;
  #resolveProjectConventions?: (worktreePath: string) => Promise<string | null>;
  #onDispatchEvent?: (event: DispatchLifecycleEvent) => void | Promise<void>;
  #closed = false;

  constructor(options: DispatchCoordinatorOptions) {
    this.#db = options.db;
    this.#chat = options.chat;
    this.#cliAuth = options.cliAuth;
    this.#uiEvents = options.uiEvents;
    this.#quietWindowMs = Math.max(0, options.quietWindowMs ?? 2_000);
    this.#maxCoalesceWindowMs = Math.max(
      this.#quietWindowMs,
      options.maxCoalesceWindowMs ?? (options.quietWindowMs !== undefined ? Math.max(options.quietWindowMs * 3, 300) : 6_000)
    );
    this.#now = options.now ?? Date.now;
    this.#isWorktreeRemovalInProgress = options.isWorktreeRemovalInProgress;
    this.#resolveProjectConventions = options.resolveProjectConventions;
    this.#onDispatchEvent = options.onDispatchEvent;
  }

  setWorktreeRemovalGuard(guard: (directory: string | undefined) => boolean): void {
    this.#isWorktreeRemovalInProgress = guard;
  }

  setTaskSpaceHooks(hooks: {
    readonly resolveProjectConventions?: (worktreePath: string) => Promise<string | null>;
    readonly onDispatchEvent?: (event: DispatchLifecycleEvent) => void | Promise<void>;
  }): void {
    this.#resolveProjectConventions = hooks.resolveProjectConventions;
    this.#onDispatchEvent = hooks.onDispatchEvent;
  }

  async #emitDispatchEvent(
    kind: DispatchLifecycleEvent['kind'],
    dispatch: DispatchRecord
  ): Promise<void> {
    if (this.#closed || this.#onDispatchEvent === undefined) return;
    try {
      await this.#onDispatchEvent({ kind, dispatch });
    } catch {
      // Never allow external observer errors to disrupt dispatch lifecycle.
    }
  }

  #assertWorktreeNotRemoving(worktreePath: string | undefined, chatDirectory?: string): void {
    if (this.#isWorktreeRemovalInProgress === undefined) return;
    if (
      this.#isWorktreeRemovalInProgress(chatDirectory) ||
      this.#isWorktreeRemovalInProgress(worktreePath)
    ) {
      const target = worktreePath ?? chatDirectory ?? '';
      throw new CliHttpError(
        409,
        'worktree_removal_in_progress',
        `Worktree '${target}' is currently being removed.`
      );
    }
  }

  #nowIso(): string {
    return new Date(this.#now()).toISOString();
  }

  async #withDispatchLock<T>(dispatchId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#dispatchLocks.get(dispatchId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(
      () => next,
      () => next
    );
    this.#dispatchLocks.set(dispatchId, queued);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#dispatchLocks.get(dispatchId) === queued) {
        this.#dispatchLocks.delete(dispatchId);
      }
    }
  }

  getChatOrchestrationMeta(
    chatId: string
  ): { readonly dispatchId?: string; readonly orchestrationDepth: number } | undefined {
    if (this.#closed) return undefined;
    try {
      const depthRow = this.#db
        .prepare('SELECT chat_id, orchestration_depth, dispatch_id FROM server_cli_chat_depths WHERE chat_id = ?')
        .get(chatId) as SqliteChatDepthRow | undefined;
      if (depthRow !== undefined) {
        return {
          orchestrationDepth: depthRow.orchestration_depth,
          ...(depthRow.dispatch_id === null ? {} : { dispatchId: depthRow.dispatch_id })
        };
      }
      const workerRow = this.#db
        .prepare(
          `SELECT dispatch_id FROM server_cli_dispatches
           WHERE worker_chat_id = ?
           ORDER BY CASE WHEN status IN ('running', 'waiting_answer') THEN 0 ELSE 1 END ASC,
                    created_at DESC,
                    rowid DESC
           LIMIT 1`
        )
        .get(chatId) as { readonly dispatch_id: string } | undefined;
      if (workerRow !== undefined) {
        return { dispatchId: workerRow.dispatch_id, orchestrationDepth: 1 };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  recordChatDepth(chatId: string, orchestrationDepth: number, dispatchId?: string): void {
    if (this.#closed) return;
    const nowIso = this.#nowIso();
    this.#db
      .prepare(
        `INSERT INTO server_cli_chat_depths (chat_id, orchestration_depth, dispatch_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           orchestration_depth = excluded.orchestration_depth,
           dispatch_id = COALESCE(excluded.dispatch_id, server_cli_chat_depths.dispatch_id)`
      )
      .run(chatId, orchestrationDepth, dispatchId ?? null, nowIso);
    this.#cliAuth.setChatOrchestrationDepth(chatId, orchestrationDepth, dispatchId);
  }

  hasDispatchForWorktree(parentChatId: string, canonicalWorktreePath: string): boolean {
    if (this.#closed) return false;
    const row = this.#db
      .prepare(
        'SELECT 1 AS present FROM server_cli_dispatches WHERE parent_chat_id = ? AND worktree_path = ? LIMIT 1'
      )
      .get(parentChatId, canonicalWorktreePath) as { readonly present: number } | undefined;
    return row !== undefined;
  }

  getDispatch(dispatchId: string): DispatchRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
      .get(dispatchId) as SqliteDispatchRow | undefined;
    return row ? mapDispatchRow(row) : undefined;
  }

  findByWorkerChatId(workerChatId: string): DispatchRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM server_cli_dispatches
         WHERE worker_chat_id = ?
         ORDER BY CASE WHEN status IN ('running', 'waiting_answer') THEN 0 ELSE 1 END ASC,
                  created_at DESC,
                  rowid DESC
         LIMIT 1`
      )
      .get(workerChatId) as SqliteDispatchRow | undefined;
    return row ? mapDispatchRow(row) : undefined;
  }

  getInflightDispatchForWorker(workerChatId: string): DispatchRecord | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM server_cli_dispatches
         WHERE worker_chat_id = ? AND status IN ('running', 'waiting_answer')
         LIMIT 1`
      )
      .get(workerChatId) as SqliteDispatchRow | undefined;
    return row ? mapDispatchRow(row) : undefined;
  }

  listDispatchesForRepo(repoRoot: string): readonly DispatchRecord[] {
    if (this.#closed) return [];
    const rows = this.#db
      .prepare(
        `SELECT * FROM server_cli_dispatches
         WHERE repo_root = ?
         ORDER BY updated_at DESC, rowid DESC`
      )
      .all(repoRoot) as SqliteDispatchRow[];
    return rows.map(mapDispatchRow);
  }

  recordPeerBranchBinding(input: {
    readonly chatId: string;
    readonly repoRoot: string;
    readonly branch: string;
    readonly subtopic?: string | null;
    readonly worktreePath?: string | null;
  }): void {
    if (this.#closed) return;
    const nowIso = this.#nowIso();
    const hasSubtopic = input.subtopic !== undefined;
    const hasWorktreePath = input.worktreePath !== undefined;
    this.#db
      .prepare(
        `INSERT INTO server_cli_peer_branch_bindings (
           chat_id, repo_root, branch, subtopic, worktree_path, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           repo_root = excluded.repo_root,
           branch = excluded.branch,
           subtopic = CASE WHEN ? = 1 THEN excluded.subtopic ELSE server_cli_peer_branch_bindings.subtopic END,
           worktree_path = CASE WHEN ? = 1 THEN excluded.worktree_path ELSE server_cli_peer_branch_bindings.worktree_path END,
           updated_at = excluded.updated_at`
      )
      .run(
        input.chatId,
        input.repoRoot,
        input.branch,
        input.subtopic ?? null,
        input.worktreePath ?? null,
        nowIso,
        hasSubtopic ? 1 : 0,
        hasWorktreePath ? 1 : 0
      );
  }

  listPeerBranchBindings(
    filter: { readonly repoRoot?: string; readonly branch?: string } = {}
  ): readonly PeerBranchBinding[] {
    if (this.#closed) return [];
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.repoRoot !== undefined) {
      conditions.push('repo_root = ?');
      params.push(filter.repoRoot);
    }
    if (filter.branch !== undefined) {
      conditions.push('branch = ?');
      params.push(filter.branch);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.#db
      .prepare(
        `SELECT chat_id, repo_root, branch, subtopic, worktree_path, updated_at
         FROM server_cli_peer_branch_bindings ${where}
         ORDER BY updated_at DESC`
      )
      .all(...params) as SqlitePeerBranchBindingRow[];
    return rows.map((row) => ({
      chatId: row.chat_id,
      repoRoot: row.repo_root,
      branch: row.branch,
      subtopic: row.subtopic,
      worktreePath: row.worktree_path,
      updatedAt: row.updated_at
    }));
  }

  listDispatches(filter: {
    readonly parentChatId?: string;
    readonly visibleToChatId?: string;
    readonly status?: string;
  } = {}): readonly DispatchRecord[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.visibleToChatId !== undefined) {
      conditions.push('(parent_chat_id = ? OR worker_chat_id = ?)');
      params.push(filter.visibleToChatId, filter.visibleToChatId);
    } else if (filter.parentChatId !== undefined) {
      conditions.push('parent_chat_id = ?');
      params.push(filter.parentChatId);
    }

    if (filter.status !== undefined) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.#db
      .prepare(`SELECT * FROM server_cli_dispatches ${where} ORDER BY created_at DESC, dispatch_id DESC`)
      .all(...params) as SqliteDispatchRow[];
    return rows.map(mapDispatchRow);
  }

  #recordWorkerActivity(workerChatId: string, candidateIso: string): void {
    const next = pickNewerIso(this.#lastActivityAtByWorker.get(workerChatId), candidateIso);
    if (next !== undefined) {
      this.#lastActivityAtByWorker.set(workerChatId, next);
    }
  }

  async #latestRecordCreatedAt(workerChatId: string): Promise<string | undefined> {
    if (typeof this.#chat.service.records !== 'function') return undefined;
    let afterSeq = 0;
    let latest: string | undefined;
    for (let page = 0; page < 50; page += 1) {
      const res = await this.#chat.service.records(workerChatId, afterSeq, 500).catch(() => undefined);
      if (res === undefined || res.records.length === 0) break;
      const tail = res.records[res.records.length - 1]!;
      latest = pickNewerIso(latest, tail.createdAt);
      afterSeq = tail.sequence;
      if (!res.hasMore) break;
    }
    return latest;
  }

  async #extractFinalAssistantSummary(
    workerChatId: string,
    activeInput: ChatInputView | undefined
  ): Promise<string> {
    const fallback = 'Read-only turn completed without explicit callback.';
    if (typeof this.#chat.service.records !== 'function') return fallback;
    const all: Array<{
      readonly executionId?: string;
      readonly kind: string;
      readonly data: Readonly<Record<string, unknown>>;
    }> = [];
    let afterSeq = 0;
    for (let page = 0; page < 50; page += 1) {
      const res = await this.#chat.service.records(workerChatId, afterSeq, 500).catch(() => undefined);
      if (res === undefined || res.records.length === 0) break;
      all.push(...res.records);
      afterSeq = res.records[res.records.length - 1]!.sequence;
      if (!res.hasMore) break;
    }
    if (all.length === 0) return fallback;
    let targetExecutionId = activeInput?.executionId;
    if (targetExecutionId === undefined) {
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const rec = all[i]!;
        if (rec.kind === 'terminal' && rec.executionId !== undefined) {
          targetExecutionId = rec.executionId;
          break;
        }
      }
    }
    let terminalText = '';
    let deltas = '';
    for (const rec of all) {
      if (targetExecutionId !== undefined && rec.executionId !== targetExecutionId) continue;
      if (rec.kind === 'reply.delta' && typeof rec.data.delta === 'string') {
        deltas += rec.data.delta;
      } else if (rec.kind === 'terminal' && typeof rec.data.text === 'string' && rec.data.text.trim() !== '') {
        terminalText = rec.data.text;
      }
    }
    const raw = terminalText.trim() !== '' ? terminalText : deltas;
    if (raw.trim() === '') return fallback;
    return truncateBounded(raw, MAX_AUTO_READONLY_SUMMARY_CHARS);
  }

  async enrichDispatch(dispatch: DispatchRecord): Promise<DispatchWithActivity> {
    let lastActivityAt = this.#lastActivityAtByWorker.get(dispatch.workerChatId);
    if (dispatch.status === 'running' && lastActivityAt === undefined) {
      const latestRecordAt = await this.#latestRecordCreatedAt(dispatch.workerChatId);
      lastActivityAt = pickNewerIso(dispatch.updatedAt, latestRecordAt) ?? dispatch.updatedAt;
      if (this.#workerStates.has(dispatch.workerChatId) && !this.#closed) {
        this.#recordWorkerActivity(dispatch.workerChatId, lastActivityAt);
      }
    } else if (lastActivityAt === undefined) {
      lastActivityAt = dispatch.updatedAt;
    }
    const lastMs = Date.parse(lastActivityAt);
    const stalled =
      dispatch.status === 'running' &&
      Number.isFinite(lastMs) &&
      this.#now() - lastMs > DISPATCH_STALL_THRESHOLD_MS;
    return {
      ...dispatch,
      lastActivityAt,
      stalled
    };
  }

  async startDispatch(input: {
    readonly parentChatId: string;
    readonly workerChatId: string;
    readonly title: string;
    readonly topic?: string;
    readonly subtopic?: string;
    readonly spec: string;
    readonly repoRoot?: string;
    readonly worktreePath: string;
    readonly branch: string | null;
    readonly managedWorktree: boolean;
    readonly task?: {
      readonly taskId: string;
      readonly title: string;
      readonly goalSummary?: string;
    };
    readonly projectConventionsMarkdown?: string | null;
    readonly operationId?: string;
  }): Promise<DispatchRecord> {
    const dispatchId =
      input.operationId !== undefined
        ? `dsp_${createHash('sha256').update(`dispatch:${input.operationId}`).digest('hex').slice(0, 16)}`
        : `dsp_${randomBytes(8).toString('hex')}`;
    const activeInputId =
      input.operationId !== undefined
        ? deterministicUuid(input.operationId, `dispatch-start:${dispatchId}`)
        : randomUUID();
    const nowIso = this.#nowIso();
    const initialEvents: readonly DispatchEventEntry[] = [
      { kind: 'started', at: nowIso, inputId: activeInputId }
    ];

    let conventionsMarkdown = input.projectConventionsMarkdown;
    if (conventionsMarkdown === undefined && this.#resolveProjectConventions !== undefined) {
      conventionsMarkdown = await this.#resolveProjectConventions(input.worktreePath).catch(
        () => null
      );
    }

    const prevDepthRow = this.#db
      .prepare('SELECT chat_id, orchestration_depth, dispatch_id FROM server_cli_chat_depths WHERE chat_id = ?')
      .get(input.workerChatId) as SqliteChatDepthRow | undefined;

    try {
      this.#db.transaction(() => {
        this.#db
          .prepare(
            `INSERT INTO server_cli_dispatches (
              dispatch_id, parent_chat_id, worker_chat_id, title, spec,
              repo_root, worktree_path, branch, managed_worktree,
              status, active_input_id, pending_wakeup, last_event_kind,
              wakeup_seq, events_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 0, 'started', 0, ?, ?, ?)`
          )
          .run(
            dispatchId,
            input.parentChatId,
            input.workerChatId,
            input.title,
            input.spec,
            input.repoRoot ?? null,
            input.worktreePath,
            input.branch,
            input.managedWorktree ? 1 : 0,
            activeInputId,
            JSON.stringify(initialEvents),
            nowIso,
            nowIso
          );

        this.recordChatDepth(input.workerChatId, 1, dispatchId);
      })();
    } catch (error) {
      const code = (error as { readonly code?: unknown })?.code;
      const message = error instanceof Error ? error.message : String(error);
      if (code === 'SQLITE_CONSTRAINT_UNIQUE' && message.includes('worker_chat_id')) {
        throw new CliHttpError(
          409,
          'dispatch_worker_busy',
          `Worker chat '${input.workerChatId}' already has an active dispatch in progress.`
        );
      }
      throw error;
    }

    this.#lastActivityAtByWorker.set(input.workerChatId, nowIso);
    this.#attachWorkerWatcher(input.workerChatId);

    const preambleText = buildWorkerPreamble({
      dispatchId,
      title: input.title,
      ...(input.topic === undefined ? {} : { topic: input.topic }),
      ...(input.subtopic === undefined ? {} : { subtopic: input.subtopic }),
      worktreePath: input.worktreePath,
      branch: input.branch,
      spec: input.spec,
      ...(input.task === undefined ? {} : { task: input.task }),
      ...(conventionsMarkdown === undefined
        ? {}
        : { projectConventionsMarkdown: conventionsMarkdown })
    });

    try {
      await this.#chat.service.submit(input.workerChatId, {
        inputId: activeInputId,
        kind: 'message',
        text: preambleText
      });
    } catch (error) {
      this.#detachWorkerWatcher(input.workerChatId);
      this.#db
        .prepare('DELETE FROM server_cli_dispatches WHERE dispatch_id = ?')
        .run(dispatchId);
      if (prevDepthRow !== undefined) {
        this.#db
          .prepare(
            `UPDATE server_cli_chat_depths
             SET orchestration_depth = ?, dispatch_id = ?
             WHERE chat_id = ?`
          )
          .run(prevDepthRow.orchestration_depth, prevDepthRow.dispatch_id, input.workerChatId);
        this.#cliAuth.setChatOrchestrationDepth(
          input.workerChatId,
          prevDepthRow.orchestration_depth,
          prevDepthRow.dispatch_id ?? undefined
        );
      } else {
        this.#db
          .prepare('DELETE FROM server_cli_chat_depths WHERE chat_id = ?')
          .run(input.workerChatId);
      }
      throw error;
    }

    if (input.repoRoot !== undefined && input.branch !== null) {
      this.recordPeerBranchBinding({
        chatId: input.workerChatId,
        repoRoot: input.repoRoot,
        branch: input.branch,
        ...(input.subtopic === undefined ? {} : { subtopic: input.subtopic }),
        worktreePath: input.worktreePath
      });
    }

    this.#uiEvents.publish({ type: 'chats.changed', chatId: input.workerChatId, reason: 'dispatch_started' });
    this.#uiEvents.publish({ type: 'chats.changed', chatId: input.parentChatId, reason: 'dispatch_started' });
    return this.getDispatch(dispatchId)!;
  }

  async markDone(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly callerDispatchId?: string;
    readonly dispatchId?: string;
    readonly summary: string;
    readonly reportFile?: string;
  }): Promise<DispatchRecord> {
    const initial = this.#resolveWorkerTargetDispatch(input);
    const finalSummary = input.summary.trim();
    if (finalSummary === '') {
      throw new CliHttpError(400, 'invalid_request', "'summary' must be a non-empty string.");
    }

    return this.#withDispatchLock(initial.dispatchId, async () => {
      const dispatch = this.getDispatch(initial.dispatchId);
      if (dispatch === undefined) {
        throw new CliHttpError(
          404,
          'dispatch_not_found',
          `Dispatch '${initial.dispatchId}' was not found.`
        );
      }
      if (dispatch.status === 'stopped') {
        throw new CliHttpError(
          409,
          'dispatch_stopped',
          `Dispatch '${dispatch.dispatchId}' has already been stopped by the coordinator.`
        );
      }

      let reportPath: string | null = dispatch.reportPath;
      if (input.reportFile !== undefined) {
        reportPath = resolveSafeReportFile(dispatch.worktreePath, input.reportFile);
      }

      const nowIso = this.#nowIso();
      const events = [
        ...dispatch.events,
        {
          kind: 'done',
          at: nowIso,
          summary: finalSummary,
          ...(reportPath === null ? {} : { reportPath })
        }
      ];

      this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = 'done',
               summary = ?,
               report_path = ?,
               pending_question_id = NULL,
               pending_question = NULL,
               escalation_reason = NULL,
               pending_wakeup = 1,
               last_event_kind = 'done',
               wakeup_seq = wakeup_seq + 1,
               wakeup_input_id = NULL,
               wakeup_batch_seq = NULL,
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ?`
        )
        .run(finalSummary, reportPath, JSON.stringify(events), nowIso, dispatch.dispatchId);

      this.#detachWorkerWatcher(dispatch.workerChatId);
      this.#scheduleParentWakeup(dispatch.parentChatId);
      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.workerChatId, reason: 'dispatch_done' });
      const updated = this.getDispatch(dispatch.dispatchId)!;
      await this.#emitDispatchEvent('done', updated);
      return updated;
    });
  }

  async markAsk(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly callerDispatchId?: string;
    readonly dispatchId?: string;
    readonly question: string;
  }): Promise<{ readonly dispatch: DispatchRecord; readonly questionId: string }> {
    const question = input.question.trim();
    if (question === '') {
      throw new CliHttpError(400, 'invalid_request', "'question' must be a non-empty string.");
    }
    const initial = this.#resolveWorkerTargetDispatch(input);

    return this.#withDispatchLock(initial.dispatchId, async () => {
      const dispatch = this.getDispatch(initial.dispatchId);
      if (dispatch === undefined) {
        throw new CliHttpError(
          404,
          'dispatch_not_found',
          `Dispatch '${initial.dispatchId}' was not found.`
        );
      }
      if (dispatch.status === 'stopped') {
        throw new CliHttpError(
          409,
          'dispatch_stopped',
          `Dispatch '${dispatch.dispatchId}' has already been stopped by the coordinator.`
        );
      }

      const questionId = `q_${randomBytes(8).toString('hex')}`;
      const nowIso = this.#nowIso();
      const events = [
        ...dispatch.events,
        { kind: 'waiting_answer', at: nowIso, questionId, question }
      ];

      this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = 'waiting_answer',
               pending_question_id = ?,
               pending_question = ?,
               escalation_reason = NULL,
               pending_wakeup = 1,
               last_event_kind = 'waiting_answer',
               wakeup_seq = wakeup_seq + 1,
               wakeup_input_id = NULL,
               wakeup_batch_seq = NULL,
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ?`
        )
        .run(questionId, question, JSON.stringify(events), nowIso, dispatch.dispatchId);

      this.#detachWorkerWatcher(dispatch.workerChatId);
      this.#scheduleParentWakeup(dispatch.parentChatId);
      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.workerChatId, reason: 'dispatch_ask' });
      const updated = this.getDispatch(dispatch.dispatchId)!;
      await this.#emitDispatchEvent('ask', updated);
      return {
        dispatch: updated,
        questionId
      };
    });
  }

  async replyToQuestion(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly questionId: string;
    readonly body: string;
    readonly operationId?: string;
  }): Promise<{ readonly dispatch: DispatchRecord; readonly questionId: string; readonly inputId: string }> {
    const questionId = input.questionId.trim();
    const bodyText = input.body;
    if (questionId === '') {
      throw new CliHttpError(400, 'invalid_request', "'id' (questionId) is required.");
    }
    if (bodyText.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'body' must be a non-empty string.");
    }

    const initialRow = this.#db
      .prepare('SELECT * FROM server_cli_dispatches WHERE pending_question_id = ?')
      .get(questionId) as SqliteDispatchRow | undefined;

    if (initialRow === undefined) {
      const allRows = this.#db
        .prepare('SELECT * FROM server_cli_dispatches')
        .all() as SqliteDispatchRow[];
      for (const candidateRow of allRows) {
        const events = parseEventsJson(candidateRow.events_json);
        if (events.some((ev) => ev.questionId === questionId)) {
          if (
            input.callerMode === 'agent_session' &&
            candidateRow.parent_chat_id !== input.callerChatId
          ) {
            throw new CliHttpError(
              403,
              'cli_caller_scope_denied',
              'Only the parent coordinator chat or local_owner may reply to this question.'
            );
          }
          if (
            candidateRow.status === 'stopped' &&
            !events.some((ev) => ev.kind === 'replied' && ev.questionId === questionId)
          ) {
            throw new CliHttpError(
              409,
              'dispatch_stopped',
              `Dispatch '${candidateRow.dispatch_id}' has already been stopped by the coordinator.`
            );
          }
          throw new CliHttpError(
            409,
            'dispatch_question_already_answered',
            `Question '${questionId}' on dispatch '${candidateRow.dispatch_id}' has already been answered.`
          );
        }
      }
      throw new CliHttpError(
        404,
        'dispatch_question_not_found',
        `Question '${questionId}' was not found.`
      );
    }

    if (input.callerMode === 'agent_session' && initialRow.parent_chat_id !== input.callerChatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Only the parent coordinator chat or local_owner may reply to this question.'
      );
    }

    return this.#withDispatchLock(initialRow.dispatch_id, async () => {
      const row = this.#db
        .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(initialRow.dispatch_id) as SqliteDispatchRow | undefined;
      if (row === undefined) {
        throw new CliHttpError(
          404,
          'dispatch_question_not_found',
          `Question '${questionId}' was not found.`
        );
      }
      const dispatch = mapDispatchRow(row);
      if (input.callerMode === 'agent_session' && dispatch.parentChatId !== input.callerChatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'Only the parent coordinator chat or local_owner may reply to this question.'
        );
      }
      if (row.status === 'stopped') {
        throw new CliHttpError(
          409,
          'dispatch_stopped',
          `Dispatch '${dispatch.dispatchId}' has already been stopped by the coordinator.`
        );
      }
      if (row.pending_question_id !== questionId) {
        throw new CliHttpError(
          409,
          'dispatch_question_already_answered',
          `Question '${questionId}' on dispatch '${dispatch.dispatchId}' has already been answered.`
        );
      }

      const workerSummary = await this.#chat.service.read(dispatch.workerChatId);
      if (workerSummary.status === 'archived') {
        throw new CliHttpError(409, 'chat_archived', 'Worker chat is archived.');
      }
      this.#assertWorktreeNotRemoving(dispatch.worktreePath, workerSummary.directory);

      const replyInputId =
        input.operationId !== undefined
          ? deterministicUuid(input.operationId, `dispatch-reply:${questionId}`)
          : randomUUID();
      const nowIso = this.#nowIso();
      const events = [
        ...dispatch.events,
        {
          kind: 'replied',
          at: nowIso,
          questionId,
          reply: bodyText,
          inputId: replyInputId
        }
      ];

      const updateRes = this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = 'running',
               pending_question_id = NULL,
               pending_question = NULL,
               escalation_reason = NULL,
               active_input_id = ?,
               pending_wakeup = 0,
               wakeup_input_id = NULL,
               wakeup_batch_seq = NULL,
               last_event_kind = 'replied',
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ?
             AND pending_question_id = ?
             AND status != 'stopped'`
        )
        .run(replyInputId, JSON.stringify(events), nowIso, dispatch.dispatchId, questionId);

      if (updateRes.changes !== 1) {
        const latest = this.getDispatch(dispatch.dispatchId);
        if (latest?.status === 'stopped') {
          throw new CliHttpError(
            409,
            'dispatch_stopped',
            `Dispatch '${dispatch.dispatchId}' has already been stopped by the coordinator.`
          );
        }
        throw new CliHttpError(
          409,
          'dispatch_question_already_answered',
          `Question '${questionId}' on dispatch '${dispatch.dispatchId}' has already been answered.`
        );
      }

      let submitCompleted = false;
      try {
        const formattedReply = `[Coordinator Reply to ${questionId}]\n\n${bodyText}`;
        if (workerSummary.queuePaused) {
          await this.#chat.service.resumeQueue(dispatch.workerChatId);
        }
        await this.#chat.service.submit(dispatch.workerChatId, {
          inputId: replyInputId,
          kind: 'message',
          text: formattedReply
        });
        submitCompleted = true;
        this.#recordWorkerActivity(dispatch.workerChatId, nowIso);
        this.#attachWorkerWatcher(dispatch.workerChatId);
      } catch (error) {
        if (!submitCompleted) {
          this.#rollbackDispatchTransition(row, replyInputId);
        }
        throw error;
      }

      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.workerChatId, reason: 'dispatch_replied' });
      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.parentChatId, reason: 'dispatch_replied' });
      const updated = this.getDispatch(dispatch.dispatchId)!;
      await this.#emitDispatchEvent('reply', updated);

      return {
        dispatch: updated,
        questionId,
        inputId: replyInputId
      };
    });
  }

  async sendToWorker(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly dispatchId: string;
    readonly body: string;
    readonly interrupt?: boolean;
    readonly operationId?: string;
  }): Promise<{ readonly dispatch: DispatchRecord; readonly inputId: string }> {
    const initial = this.getDispatch(input.dispatchId);
    if (initial === undefined) {
      throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${input.dispatchId}' was not found.`);
    }
    if (input.callerMode === 'agent_session' && initial.parentChatId !== input.callerChatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Only the parent coordinator chat or local_owner may send follow-up instructions to this dispatch.'
      );
    }
    if (input.body.trim() === '') {
      throw new CliHttpError(400, 'invalid_request', "'body' must be a non-empty string.");
    }

    return this.#withDispatchLock(input.dispatchId, async () => {
      const prevRow = this.#db
        .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(input.dispatchId) as SqliteDispatchRow | undefined;
      if (prevRow === undefined) {
        throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${input.dispatchId}' was not found.`);
      }
      const prevDispatch = mapDispatchRow(prevRow);
      if (input.callerMode === 'agent_session' && prevDispatch.parentChatId !== input.callerChatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'Only the parent coordinator chat or local_owner may send follow-up instructions to this dispatch.'
        );
      }

      const preSummary = await this.#chat.service.read(prevDispatch.workerChatId);
      if (preSummary.status === 'archived') {
        throw new CliHttpError(409, 'chat_archived', 'Worker chat is archived.');
      }
      this.#assertWorktreeNotRemoving(prevDispatch.worktreePath, preSummary.directory);

      const sendInputId =
        input.operationId !== undefined
          ? deterministicUuid(input.operationId, `dispatch-send:${prevDispatch.dispatchId}`)
          : randomUUID();
      const nowIso = this.#nowIso();
      const events = [
        ...prevDispatch.events,
        { kind: 'sent', at: nowIso, body: input.body, inputId: sendInputId }
      ];

      try {
        this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'running',
                 pending_question_id = NULL,
                 pending_question = NULL,
                 escalation_reason = NULL,
                 active_input_id = ?,
                 pending_wakeup = 0,
                 wakeup_input_id = NULL,
                 wakeup_batch_seq = NULL,
                 last_event_kind = 'sent',
                 events_json = ?,
                 updated_at = ?
             WHERE dispatch_id = ?`
          )
          .run(sendInputId, JSON.stringify(events), nowIso, prevDispatch.dispatchId);
      } catch (error) {
        const code = (error as { readonly code?: unknown })?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code === 'SQLITE_CONSTRAINT_UNIQUE' && message.includes('worker_chat_id')) {
          throw new CliHttpError(
            409,
            'dispatch_worker_busy',
            `Worker chat '${prevDispatch.workerChatId}' already has a newer active dispatch in progress.`
          );
        }
        throw error;
      }

      let submitCompleted = false;
      try {
        if (preSummary.queuePaused) {
          await this.#chat.service.resumeQueue(prevDispatch.workerChatId);
        }
        await this.#chat.service.submit(prevDispatch.workerChatId, {
          inputId: sendInputId,
          kind: 'message',
          text: input.body
        });
        submitCompleted = true;
        this.#recordWorkerActivity(prevDispatch.workerChatId, nowIso);
        this.#attachWorkerWatcher(prevDispatch.workerChatId);
      } catch (error) {
        if (!submitCompleted) {
          this.#rollbackDispatchTransition(prevRow, sendInputId);
        }
        throw error;
      }

      if (input.interrupt === true && preSummary.currentInputId !== undefined) {
        let caughtInterruptError: unknown;
        let returnedUnconfirmedStatus: string | undefined;
        try {
          const interruptReceipt = await this.#chat.service.interruptAndSend(
            prevDispatch.workerChatId,
            sendInputId,
            {
              operationId:
                input.operationId !== undefined
                  ? deterministicUuid(input.operationId, `dispatch-interrupt:${prevDispatch.dispatchId}`)
                  : randomUUID(),
              expectedCurrentInputId: preSummary.currentInputId
            }
          );
          if (
            interruptReceipt.stop.status === 'unknown' ||
            interruptReceipt.stop.status === 'failed'
          ) {
            returnedUnconfirmedStatus = interruptReceipt.stop.status;
          }
        } catch (interruptError) {
          caughtInterruptError = interruptError;
        }

        if (caughtInterruptError !== undefined || returnedUnconfirmedStatus !== undefined) {
          const [freshSummary, freshInput] = await Promise.all([
            this.#chat.service.read(prevDispatch.workerChatId).catch(() => undefined),
            this.#chat.service.readInput(prevDispatch.workerChatId, sendInputId).catch(() => undefined)
          ]);
          const naturallyAdvanced =
            freshSummary?.currentInputId === sendInputId ||
            freshInput?.status === 'running' ||
            freshInput?.status === 'succeeded';
          if (!naturallyAdvanced) {
            const detail =
              caughtInterruptError !== undefined
                ? `but immediate interrupt failed: ${
                    caughtInterruptError instanceof Error
                      ? caughtInterruptError.message
                      : String(caughtInterruptError)
                  }`
                : `but interrupt returned status '${returnedUnconfirmedStatus}'.`;
            throw new CliHttpError(
              409,
              'dispatch_interrupt_failed',
              `Message '${sendInputId}' was enqueued on worker chat '${prevDispatch.workerChatId}', ${detail}`
            );
          }
        }
      }

      this.#uiEvents.publish({ type: 'chats.changed', chatId: prevDispatch.workerChatId, reason: 'dispatch_sent' });
      return {
        dispatch: this.getDispatch(prevDispatch.dispatchId)!,
        inputId: sendInputId
      };
    });
  }

  async stopDispatch(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly dispatchId: string;
    readonly operationId?: string;
  }): Promise<{ readonly dispatch: DispatchRecord; readonly stopReceipt: unknown }> {
    const initial = this.getDispatch(input.dispatchId);
    if (initial === undefined) {
      throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${input.dispatchId}' was not found.`);
    }
    if (input.callerMode === 'agent_session' && initial.parentChatId !== input.callerChatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'Only the parent coordinator chat or local_owner may stop this dispatch.'
      );
    }

    return this.#withDispatchLock(input.dispatchId, async () => {
      const dispatch = this.getDispatch(input.dispatchId);
      if (dispatch === undefined) {
        throw new CliHttpError(404, 'dispatch_not_found', `Dispatch '${input.dispatchId}' was not found.`);
      }
      if (input.callerMode === 'agent_session' && dispatch.parentChatId !== input.callerChatId) {
        throw new CliHttpError(
          403,
          'cli_caller_scope_denied',
          'Only the parent coordinator chat or local_owner may stop this dispatch.'
        );
      }

      const nowIso = this.#nowIso();
      const events = [...dispatch.events, { kind: 'stopped', at: nowIso }];

      // Mark stopped and suppress wakeup BEFORE stopping the chat so stop interruption never escalates.
      this.#detachWorkerWatcher(dispatch.workerChatId);
      this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = 'stopped',
               pending_question_id = NULL,
               pending_question = NULL,
               escalation_reason = NULL,
               pending_wakeup = 0,
               wakeup_input_id = NULL,
               wakeup_batch_seq = NULL,
               last_event_kind = 'stopped',
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ?`
        )
        .run(JSON.stringify(events), nowIso, dispatch.dispatchId);

      const stopOpId =
        input.operationId !== undefined
          ? deterministicUuid(input.operationId, `dispatch-stop:${dispatch.dispatchId}`)
          : randomUUID();
      const stopReceipt = await this.#chat.service.stop(dispatch.workerChatId, { operationId: stopOpId });

      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.workerChatId, reason: 'dispatch_stopped' });
      this.#uiEvents.publish({ type: 'chats.changed', chatId: dispatch.parentChatId, reason: 'dispatch_stopped' });
      const updated = this.getDispatch(dispatch.dispatchId)!;
      await this.#emitDispatchEvent('stopped', updated);
      return {
        dispatch: updated,
        stopReceipt
      };
    });
  }

  async forceStopDispatchForChat(workerChatId: string): Promise<(() => Promise<void>) | undefined> {
    const initial = this.findByWorkerChatId(workerChatId);
    if (initial === undefined || (initial.status !== 'running' && initial.status !== 'waiting_answer')) {
      return undefined;
    }

    return this.#withDispatchLock(initial.dispatchId, async () => {
      const prevRow = this.#db
        .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(initial.dispatchId) as SqliteDispatchRow | undefined;
      if (prevRow === undefined || (prevRow.status !== 'running' && prevRow.status !== 'waiting_answer')) {
        return undefined;
      }

      const prevDispatch = mapDispatchRow(prevRow);
      const nowIso = this.#nowIso();
      const events = [
        ...prevDispatch.events,
        { kind: 'stopped', at: nowIso, reason: 'worktree_force_removed' }
      ];
      this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = 'stopped',
               pending_question_id = NULL,
               pending_question = NULL,
               escalation_reason = NULL,
               pending_wakeup = 0,
               wakeup_input_id = NULL,
               wakeup_batch_seq = NULL,
               last_event_kind = 'stopped',
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ? AND status IN ('running', 'waiting_answer')`
        )
        .run(JSON.stringify(events), nowIso, prevDispatch.dispatchId);
      this.#detachWorkerWatcher(workerChatId);

      return async () => {
        if (this.#closed) return;
        await this.#withDispatchLock(prevRow.dispatch_id, async () => {
          if (this.#closed) return;
          const res = this.#db
            .prepare(
              `UPDATE server_cli_dispatches
               SET status = ?,
                   pending_question_id = ?,
                   pending_question = ?,
                   escalation_reason = ?,
                   active_input_id = ?,
                   pending_wakeup = ?,
                   last_event_kind = ?,
                   wakeup_input_id = ?,
                   wakeup_batch_seq = ?,
                   events_json = ?,
                   updated_at = ?
               WHERE dispatch_id = ? AND status = 'stopped' AND updated_at = ?`
            )
            .run(
              prevRow.status,
              prevRow.pending_question_id,
              prevRow.pending_question,
              prevRow.escalation_reason,
              prevRow.active_input_id,
              prevRow.pending_wakeup,
              prevRow.last_event_kind,
              prevRow.wakeup_input_id,
              prevRow.wakeup_batch_seq,
              prevRow.events_json,
              prevRow.updated_at,
              prevRow.dispatch_id,
              nowIso
            );
          if (res.changes === 1) {
            if (prevRow.status === 'running') {
              this.#attachWorkerWatcher(prevRow.worker_chat_id);
              void this.#evaluateWorkerChat(prevRow.worker_chat_id);
            }
            if (prevRow.pending_wakeup === 1) {
              this.#scheduleParentWakeup(prevRow.parent_chat_id);
            }
          }
        });
      };
    });
  }

  #rollbackDispatchTransition(prevRow: SqliteDispatchRow, expectedActiveInputId: string): void {
    const res = this.#db
      .prepare(
        `UPDATE server_cli_dispatches
         SET status = ?,
             pending_question_id = ?,
             pending_question = ?,
             escalation_reason = ?,
             active_input_id = ?,
             pending_wakeup = ?,
             last_event_kind = ?,
             wakeup_input_id = ?,
             wakeup_batch_seq = ?,
             events_json = ?,
             updated_at = ?
         WHERE dispatch_id = ? AND status = 'running' AND active_input_id = ?`
      )
      .run(
        prevRow.status,
        prevRow.pending_question_id,
        prevRow.pending_question,
        prevRow.escalation_reason,
        prevRow.active_input_id,
        prevRow.pending_wakeup,
        prevRow.last_event_kind,
        prevRow.wakeup_input_id,
        prevRow.wakeup_batch_seq,
        prevRow.events_json,
        prevRow.updated_at,
        prevRow.dispatch_id,
        expectedActiveInputId
      );
    if (res.changes === 1) {
      if (prevRow.status === 'running') {
        this.#attachWorkerWatcher(prevRow.worker_chat_id);
      } else {
        this.#detachWorkerWatcher(prevRow.worker_chat_id);
      }
      if (prevRow.pending_wakeup === 1) {
        this.#scheduleParentWakeup(prevRow.parent_chat_id);
      }
    }
  }

  start(): void {
    if (this.#closed) return;
    const runningRows = this.#db
      .prepare("SELECT worker_chat_id FROM server_cli_dispatches WHERE status = 'running'")
      .all() as Array<{ readonly worker_chat_id: string }>;
    for (const row of runningRows) {
      this.#attachWorkerWatcher(row.worker_chat_id);
      void this.#evaluateWorkerChat(row.worker_chat_id);
    }

    const pendingParents = this.#db
      .prepare(
        'SELECT DISTINCT parent_chat_id FROM server_cli_dispatches WHERE pending_wakeup = 1'
      )
      .all() as Array<{ readonly parent_chat_id: string }>;
    for (const row of pendingParents) {
      this.#scheduleParentWakeup(row.parent_chat_id);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const state of this.#workerStates.values()) {
      state.unsubscribe?.();
    }
    this.#workerStates.clear();
    this.#lastActivityAtByWorker.clear();
    for (const parentState of this.#parentStates.values()) {
      if (parentState.timer !== undefined) {
        clearTimeout(parentState.timer);
      }
    }
    this.#parentStates.clear();
  }

  #resolveWorkerTargetDispatch(input: {
    readonly callerMode: 'local_owner' | 'agent_session';
    readonly callerChatId?: string;
    readonly callerDispatchId?: string;
    readonly dispatchId?: string;
  }): DispatchRecord {
    const explicitId = input.dispatchId?.trim() || undefined;
    let dispatch: DispatchRecord | undefined;
    if (explicitId !== undefined) {
      dispatch = this.getDispatch(explicitId);
    } else if (input.callerDispatchId) {
      dispatch = this.getDispatch(input.callerDispatchId);
    } else if (input.callerMode === 'agent_session' && input.callerChatId) {
      dispatch = this.findByWorkerChatId(input.callerChatId);
    }

    if (dispatch === undefined) {
      throw new CliHttpError(
        404,
        'dispatch_not_found',
        explicitId !== undefined
          ? `Dispatch '${explicitId}' was not found.`
          : 'No active dispatch matched this caller; pass --dispatch <dispatchId>.'
      );
    }

    if (input.callerMode === 'agent_session' && dispatch.workerChatId !== input.callerChatId) {
      throw new CliHttpError(
        403,
        'cli_caller_scope_denied',
        'A worker session may only call done/ask for its own assigned dispatch.'
      );
    }
    return dispatch;
  }

  #attachWorkerWatcher(workerChatId: string): void {
    if (this.#closed) return;
    let state = this.#workerStates.get(workerChatId);
    if (state !== undefined) return;
    state = { busy: false, rerun: false };
    state.unsubscribe = this.#chat.service.subscribeRecords(
      workerChatId,
      () => {
        this.#recordWorkerActivity(workerChatId, this.#nowIso());
        void this.#evaluateWorkerChat(workerChatId);
      },
      () => {
        this.#detachWorkerWatcher(workerChatId);
      }
    );
    this.#workerStates.set(workerChatId, state);
  }

  #detachWorkerWatcher(workerChatId: string): void {
    const state = this.#workerStates.get(workerChatId);
    if (state === undefined) return;
    state.unsubscribe?.();
    state.unsubscribe = undefined;
    this.#workerStates.delete(workerChatId);
    this.#lastActivityAtByWorker.delete(workerChatId);
  }

  async #scanInputsForSettlement(
    chatId: string,
    summary: ChatSummary,
    activeInputId: string | null
  ): Promise<
    | { readonly settled: false }
    | {
        readonly settled: true;
        readonly activeInput: ChatInputView | undefined;
        readonly lastNonPendingInput: ChatInputView | undefined;
        readonly hasPendingAfterLastNonPending: boolean;
        readonly maxPendingQueueOrder: number | undefined;
      }
  > {
    if (summary.currentInputId !== undefined || summary.currentExecutionId !== undefined) {
      return { settled: false };
    }

    const PAGE_SIZE = 200;
    let afterOrder = 0;
    let matchedActiveInput: ChatInputView | undefined;
    let lastInput: ChatInputView | undefined;
    let lastNonPendingInput: ChatInputView | undefined;
    let hasPendingAfterLastNonPending = false;
    let maxPendingQueueOrder: number | undefined;

    for (;;) {
      const page = await this.#chat.service.inputs(chatId, {
        afterOrder,
        limit: PAGE_SIZE
      });
      if (page.length === 0) {
        break;
      }
      if (!isChatTurnSettled(summary, page)) {
        return { settled: false };
      }
      for (const item of page) {
        if (activeInputId !== null && item.inputId === activeInputId) {
          matchedActiveInput = item;
        }
        if (UNSETTLED_QUEUED_INPUT_STATUSES.has(item.status)) {
          hasPendingAfterLastNonPending = true;
          if (typeof item.queueOrder === 'number') {
            maxPendingQueueOrder =
              maxPendingQueueOrder === undefined
                ? item.queueOrder
                : Math.max(maxPendingQueueOrder, item.queueOrder);
          }
        } else {
          lastNonPendingInput = item;
          hasPendingAfterLastNonPending = false;
        }
        lastInput = item;
      }
      if (page.length < PAGE_SIZE) {
        break;
      }
      const tailOrder = page[page.length - 1]?.queueOrder;
      if (typeof tailOrder !== 'number' || tailOrder <= afterOrder) {
        break;
      }
      afterOrder = tailOrder;
    }

    return {
      settled: true,
      activeInput: activeInputId !== null ? matchedActiveInput : lastInput,
      lastNonPendingInput,
      hasPendingAfterLastNonPending,
      maxPendingQueueOrder
    };
  }

  async #evaluateWorkerChat(workerChatId: string): Promise<void> {
    if (this.#closed) return;
    const state = this.#workerStates.get(workerChatId);
    if (state === undefined) return;
    if (state.busy) {
      state.rerun = true;
      return;
    }
    state.busy = true;

    try {
      do {
        state.rerun = false;
        if (this.#closed) return;

        const dispatch = this.findByWorkerChatId(workerChatId);
        if (dispatch === undefined || dispatch.status !== 'running') {
          this.#detachWorkerWatcher(workerChatId);
          return;
        }
        const inflightLock = this.#dispatchLocks.get(dispatch.dispatchId);
        if (inflightLock !== undefined) {
          await inflightLock.catch(() => undefined);
          state.rerun = true;
          continue;
        }

        let summary: ChatSummary;
        let scanResult:
          | { readonly settled: false }
          | {
              readonly settled: true;
              readonly activeInput: ChatInputView | undefined;
              readonly lastNonPendingInput: ChatInputView | undefined;
              readonly hasPendingAfterLastNonPending: boolean;
              readonly maxPendingQueueOrder: number | undefined;
            };
        try {
          summary = await this.#chat.service.read(workerChatId);
          if (this.#closed) return;
          scanResult = await this.#scanInputsForSettlement(
            workerChatId,
            summary,
            dispatch.activeInputId
          );
        } catch {
          return;
        }
        if (this.#closed) return;

        const latest = this.findByWorkerChatId(workerChatId);
        if (latest === undefined || latest.status !== 'running') {
          this.#detachWorkerWatcher(workerChatId);
          return;
        }

        if (!scanResult.settled) {
          continue;
        }

        let activeInput = scanResult.activeInput;
        if (activeInput === undefined && latest.activeInputId !== null) {
          activeInput = await this.#chat.service
            .readInput(workerChatId, latest.activeInputId)
            .catch(() => undefined);
        }
        if (this.#closed) return;

        if (activeInput === undefined) {
          continue;
        }
        const activeIsPending = UNSETTLED_QUEUED_INPUT_STATUSES.has(activeInput.status);
        let escalationSource: ChatInputView = activeInput;
        if (summary.queuePaused && activeIsPending) {
          escalationSource = scanResult.lastNonPendingInput ?? activeInput;
        } else if (!TERMINAL_INPUT_STATUSES.has(escalationSource.status)) {
          continue;
        }

        const pausedWithPendingFollowUp =
          summary.queuePaused &&
          (activeIsPending ||
            scanResult.hasPendingAfterLastNonPending ||
            (scanResult.maxPendingQueueOrder !== undefined &&
              (escalationSource.queueOrder === undefined ||
                scanResult.maxPendingQueueOrder > escalationSource.queueOrder)));

        if (!pausedWithPendingFollowUp && escalationSource.status === 'succeeded') {
          const effectivePermissionMode =
            summary.settings?.permissionMode ??
            (await this.#cliAuth.resolveEffectivePermissionMode({
              mode: 'agent_session',
              chatId: workerChatId,
              roleId: summary.roleId,
              orchestrationDepth: 1,
              issuedAt: 0
            }));
          if (this.#closed) return;
          if (effectivePermissionMode === 'plan') {
            const autoSummary = await this.#extractFinalAssistantSummary(workerChatId, escalationSource);
            if (this.#closed) return;
            if (this.#dispatchLocks.has(latest.dispatchId)) {
              state.rerun = true;
              continue;
            }
            const nowIso = this.#nowIso();
            const latestAgain = this.findByWorkerChatId(workerChatId);
            if (latestAgain === undefined || latestAgain.status !== 'running') {
              this.#detachWorkerWatcher(workerChatId);
              return;
            }
            const events: readonly DispatchEventEntry[] = [
              ...latestAgain.events,
              {
                kind: 'done',
                at: nowIso,
                summary: autoSummary,
                completionMode: 'auto_readonly_turn',
                ...(escalationSource.inputId === undefined ? {} : { inputId: escalationSource.inputId })
              }
            ];
            const completedUpdate = this.#db
              .prepare(
                `UPDATE server_cli_dispatches
                 SET status = 'done',
                     summary = ?,
                     pending_question_id = NULL,
                     pending_question = NULL,
                     escalation_reason = NULL,
                     pending_wakeup = 1,
                     last_event_kind = 'done',
                     wakeup_seq = wakeup_seq + 1,
                     wakeup_input_id = NULL,
                     wakeup_batch_seq = NULL,
                     events_json = ?,
                     updated_at = ?
                 WHERE dispatch_id = ? AND status = 'running'`
              )
              .run(autoSummary, JSON.stringify(events), nowIso, latestAgain.dispatchId);

            this.#detachWorkerWatcher(workerChatId);
            if (completedUpdate.changes > 0) {
              this.#scheduleParentWakeup(latestAgain.parentChatId);
              this.#uiEvents.publish({
                type: 'chats.changed',
                chatId: workerChatId,
                reason: 'dispatch_done'
              });
              const completed = this.getDispatch(latestAgain.dispatchId);
              if (completed !== undefined) {
                await this.#emitDispatchEvent('done', completed);
              }
            }
            return;
          }
        }

        const escalationReason =
          escalationSource.status === 'failed' || escalationSource.status === 'unknown'
            ? 'worker_turn_failed'
            : escalationSource.status === 'rejected'
              ? 'worker_turn_rejected'
              : escalationSource.status === 'interrupted' || escalationSource.status === 'withdrawn'
                ? 'worker_turn_interrupted'
                : summary.queuePaused && UNSETTLED_QUEUED_INPUT_STATUSES.has(escalationSource.status)
                  ? 'worker_turn_failed'
                  : pausedWithPendingFollowUp
                    ? 'worker_paused_with_pending_input'
                    : 'worker_exited_without_callback';

        if (this.#dispatchLocks.has(latest.dispatchId)) {
          state.rerun = true;
          continue;
        }

        const nowIso = this.#nowIso();
        const latestAgain = this.findByWorkerChatId(workerChatId);
        if (latestAgain === undefined || latestAgain.status !== 'running') {
          this.#detachWorkerWatcher(workerChatId);
          return;
        }

        const events = [
          ...latestAgain.events,
          { kind: 'escalated', at: nowIso, escalationReason }
        ];

        const updated = this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'escalated',
                 escalation_reason = ?,
                 pending_question_id = NULL,
                 pending_question = NULL,
                 pending_wakeup = 1,
                 last_event_kind = 'escalated',
                 wakeup_seq = wakeup_seq + 1,
                 wakeup_input_id = NULL,
                 wakeup_batch_seq = NULL,
                 events_json = ?,
                 updated_at = ?
             WHERE dispatch_id = ? AND status = 'running'`
          )
          .run(escalationReason, JSON.stringify(events), nowIso, latestAgain.dispatchId);

        this.#detachWorkerWatcher(workerChatId);
        if (updated.changes > 0) {
          this.#scheduleParentWakeup(latestAgain.parentChatId);
          this.#uiEvents.publish({
            type: 'chats.changed',
            chatId: workerChatId,
            reason: 'dispatch_escalated'
          });
          const escalated = this.getDispatch(latestAgain.dispatchId);
          if (escalated !== undefined) {
            await this.#emitDispatchEvent('escalated', escalated);
          }
        }
        return;
      } while (state.rerun && !this.#closed);
    } finally {
      state.busy = false;
    }
  }

  #scheduleParentWakeup(parentChatId: string): void {
    if (this.#closed) return;
    let state = this.#parentStates.get(parentChatId);
    if (state === undefined) {
      state = { flushing: false, flushRequestedAfter: false, consecutiveFailures: 0 };
      this.#parentStates.set(parentChatId, state);
    } else {
      state.consecutiveFailures = 0;
    }
    if (state.flushing) {
      state.flushRequestedAfter = true;
      return;
    }
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    const now = this.#now();
    state.firstEventAtMs ??= now;
    const elapsed = Math.max(0, now - state.firstEventAtMs);
    const delay = Math.max(
      0,
      Math.min(this.#quietWindowMs, this.#maxCoalesceWindowMs - elapsed)
    );
    state.timer = setTimeout(() => {
      void this.#flushParentWakeups(parentChatId);
    }, delay);
    state.timer.unref?.();
  }

  #freezeWakeupBatch(
    batchRows: readonly SqliteDispatchRow[],
    parentChatId: string
  ): {
    readonly wakeupInputId: string;
    readonly snapshots: readonly { readonly dispatchId: string; readonly wakeupSeq: number }[];
  } {
    const snapshots = batchRows.map((row) => ({
      dispatchId: row.dispatch_id,
      wakeupSeq: row.wakeup_seq
    }));
    const wakeupInputId = deterministicUuid(
      `${parentChatId}:${snapshots.map((s) => `${s.dispatchId}@${s.wakeupSeq}`).join(',')}`,
      'dispatch-wakeup'
    );
    const freezeStmt = this.#db.prepare(
      `UPDATE server_cli_dispatches
       SET wakeup_input_id = ?, wakeup_batch_seq = ?
       WHERE dispatch_id = ? AND wakeup_seq = ? AND pending_wakeup = 1 AND wakeup_input_id IS NULL`
    );
    this.#db.transaction(() => {
      for (const snap of snapshots) {
        freezeStmt.run(wakeupInputId, snap.wakeupSeq, snap.dispatchId, snap.wakeupSeq);
      }
    })();
    return { wakeupInputId, snapshots };
  }

  async #flushParentWakeups(parentChatId: string): Promise<void> {
    if (this.#closed) return;
    const state = this.#parentStates.get(parentChatId);
    if (state === undefined || state.flushing) return;

    state.flushing = true;
    state.flushRequestedAfter = false;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }

    let flushSucceeded = false;
    let scheduleBackoffMs: number | undefined;

    try {
      const allPendingRows = this.#db
        .prepare(
          `SELECT * FROM server_cli_dispatches
           WHERE parent_chat_id = ? AND pending_wakeup = 1
           ORDER BY updated_at ASC, dispatch_id ASC`
        )
        .all(parentChatId) as SqliteDispatchRow[];

      if (allPendingRows.length === 0) {
        flushSucceeded = true;
        state.consecutiveFailures = 0;
        return;
      }

      const frozenRow = allPendingRows.find((r) => r.wakeup_input_id !== null);
      let batchRows: SqliteDispatchRow[];
      let snapshots: readonly { readonly dispatchId: string; readonly wakeupSeq: number }[];
      let wakeupInputId: string;

      if (frozenRow !== undefined) {
        const frozenInputId = frozenRow.wakeup_input_id!;
        batchRows = allPendingRows.filter(
          (r) =>
            r.wakeup_input_id === frozenInputId &&
            r.wakeup_batch_seq !== null &&
            r.wakeup_batch_seq === r.wakeup_seq
        );
        if (batchRows.length === 0) {
          this.#db
            .prepare(
              `UPDATE server_cli_dispatches
               SET wakeup_input_id = NULL, wakeup_batch_seq = NULL
               WHERE parent_chat_id = ? AND wakeup_input_id = ?`
            )
            .run(parentChatId, frozenInputId);
          batchRows = allPendingRows.filter((r) => r.wakeup_input_id === null);
          const frozen = this.#freezeWakeupBatch(batchRows, parentChatId);
          wakeupInputId = frozen.wakeupInputId;
          snapshots = frozen.snapshots;
        } else {
          wakeupInputId = frozenInputId;
          snapshots = batchRows.map((r) => ({
            dispatchId: r.dispatch_id,
            wakeupSeq: r.wakeup_seq
          }));
        }
      } else {
        batchRows = allPendingRows;
        const frozen = this.#freezeWakeupBatch(batchRows, parentChatId);
        wakeupInputId = frozen.wakeupInputId;
        snapshots = frozen.snapshots;
      }

      const runningCountRow = this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM server_cli_dispatches WHERE parent_chat_id = ? AND status = 'running'"
        )
        .get(parentChatId) as { readonly count: number };
      const runningCount = runningCountRow.count;

      let parentChat: ChatSummary | undefined;
      let parentNotFound = false;
      try {
        parentChat = await this.#chat.service.read(parentChatId);
      } catch (readError) {
        const code = (readError as { readonly code?: unknown })?.code;
        if (readError instanceof ChatModuleError && code === 'chat_not_found') {
          parentNotFound = true;
        } else {
          throw readError;
        }
      }
      if (this.#closed) return;

      if (parentNotFound || parentChat?.status === 'archived') {
        this.#clearWakeupSnapshots(snapshots);
        flushSucceeded = true;
        state.consecutiveFailures = 0;
        return;
      }

      const wakeupText = this.#formatWakeupMessage(
        parentChatId,
        batchRows.map(mapDispatchRow),
        runningCount
      );

      try {
        await this.#chat.service.submit(parentChatId, {
          inputId: wakeupInputId,
          kind: 'message',
          text: wakeupText
        });
      } catch (submitError) {
        const code = (submitError as { readonly code?: unknown })?.code;
        if (
          submitError instanceof ChatModuleError &&
          (code === 'chat_archived' || code === 'chat_not_found')
        ) {
          this.#clearWakeupSnapshots(snapshots);
          flushSucceeded = true;
          state.consecutiveFailures = 0;
          return;
        }
        const existing = await this.#chat.service
          .readInput(parentChatId, wakeupInputId)
          .catch(() => undefined);
        if (existing === undefined || existing.chatId !== parentChatId) {
          throw submitError;
        }
      }

      this.#clearWakeupSnapshots(snapshots);
      flushSucceeded = true;
      state.consecutiveFailures = 0;
      if (!this.#closed) {
        this.#uiEvents.publish({
          type: 'chats.changed',
          chatId: parentChatId,
          reason: 'dispatch_wakeup'
        });
      }
    } catch {
      state.consecutiveFailures += 1;
      if (state.consecutiveFailures <= 3) {
        scheduleBackoffMs = Math.min(
          this.#maxCoalesceWindowMs,
          Math.max(2_000, this.#quietWindowMs) * 2 ** state.consecutiveFailures
        );
      }
    } finally {
      state.flushing = false;
      state.firstEventAtMs = undefined;
      if (!this.#closed) {
        if (flushSucceeded) {
          const remaining = this.#db
            .prepare(
              'SELECT 1 AS present FROM server_cli_dispatches WHERE parent_chat_id = ? AND pending_wakeup = 1 LIMIT 1'
            )
            .get(parentChatId) as { readonly present: number } | undefined;
          if (state.flushRequestedAfter || remaining !== undefined) {
            this.#scheduleParentWakeup(parentChatId);
          }
        } else if (state.flushRequestedAfter) {
          state.consecutiveFailures = 0;
          this.#scheduleParentWakeup(parentChatId);
        } else if (scheduleBackoffMs !== undefined) {
          state.timer = setTimeout(() => {
            void this.#flushParentWakeups(parentChatId);
          }, scheduleBackoffMs);
          state.timer.unref?.();
        }
      }
    }
  }

  #clearWakeupSnapshots(
    snapshots: readonly { readonly dispatchId: string; readonly wakeupSeq: number }[]
  ): void {
    const stmt = this.#db.prepare(
      `UPDATE server_cli_dispatches
       SET pending_wakeup = 0,
           wakeup_input_id = NULL,
           wakeup_batch_seq = NULL
       WHERE dispatch_id = ? AND wakeup_seq = ?`
    );
    this.#db.transaction(() => {
      for (const snap of snapshots) {
        stmt.run(snap.dispatchId, snap.wakeupSeq);
      }
    })();
  }

  #formatWakeupMessage(
    parentChatId: string,
    items: readonly DispatchRecord[],
    runningCount: number
  ): string {
    const openTag = `<sidera_dispatch_wakeup parent_chat_id="${escapeXmlAttr(parentChatId)}" event_count="${items.length}" still_running="${runningCount}">`;
    const bodyBlocks: string[] = [];
    items.forEach((item, index) => {
      const idx = index + 1;
      const branchText = item.branch ?? 'detached';
      if (item.status === 'done') {
        const tag = isAutoReadonlyCompletion(item) ? '[DONE · auto_readonly_turn]' : 'DONE';
        bodyBlocks.push(
          `[${idx}] ${tag} · ${item.dispatchId} — ${item.title} (branch: ${branchText})`,
          `    Summary: ${formatIndentedValue(item.summary ?? '(no summary)')}`,
          ...(item.reportPath ? [`    Report: ${item.reportPath}`] : []),
          `    Worktree: ${item.worktreePath}`,
          `    Inspect: "$SIDERA_CLI" dispatch read ${item.dispatchId} --json`
        );
      } else if (item.status === 'waiting_answer') {
        const qId = item.pendingQuestionId ?? 'q_unknown';
        bodyBlocks.push(
          `[${idx}] WAITING_ANSWER · ${item.dispatchId} (questionId: ${qId}) — ${item.title} (branch: ${branchText})`,
          `    Question: ${formatIndentedValue(item.pendingQuestion ?? '')}`,
          `    Reply: "$SIDERA_CLI" dispatch reply --id ${qId} --body "<your answer>" --json`
        );
      } else {
        bodyBlocks.push(
          `[${idx}] ESCALATED · ${item.dispatchId} — ${item.title} (branch: ${branchText})`,
          `    Escalation: ${item.escalationReason ?? 'worker_exited_without_callback'}`,
          `    Worktree: ${item.worktreePath}`,
          `    Inspect: "$SIDERA_CLI" dispatch read ${item.dispatchId} --json`,
          `    Resume: "$SIDERA_CLI" dispatch send ${item.dispatchId} --body "<next instruction>" --json`
        );
      }
      if (index < items.length - 1) bodyBlocks.push('');
    });
    const body = escapeWakeupEnvelopeBody(bodyBlocks.join('\n'));
    return body === ''
      ? `${openTag}\n</sidera_dispatch_wakeup>`
      : `${openTag}\n${body}\n</sidera_dispatch_wakeup>`;
  }
}

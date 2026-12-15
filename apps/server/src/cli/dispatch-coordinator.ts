import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, realpathSync } from 'node:fs';
import os from 'node:os';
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
  },
  {
    id: '0004-cli-dispatch-mandate-and-outbox',
    statements: [
      `ALTER TABLE server_cli_dispatches ADD COLUMN mandate_json TEXT;`,
      `ALTER TABLE server_cli_dispatches ADD COLUMN pending_question_reason TEXT;`,
      `CREATE TABLE IF NOT EXISTS server_cli_wakeup_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_chat_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        wakeup_seq INTEGER NOT NULL,
        priority INTEGER NOT NULL DEFAULT 2,
        event_kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        wakeup_input_id TEXT,
        UNIQUE(dispatch_id, wakeup_seq)
      );`,
      `CREATE INDEX IF NOT EXISTS idx_server_cli_wakeup_outbox_pending
        ON server_cli_wakeup_outbox (parent_chat_id, delivered_at, priority ASC, seq ASC);`
    ]
  }
];

export type DispatchStatus = 'running' | 'waiting_answer' | 'done' | 'escalated' | 'stopped';

export const AUTO_REVIEW_POLICIES = ['none', 'code', 'code+qa'] as const;
export type AutoReviewPolicy = (typeof AUTO_REVIEW_POLICIES)[number];

export const DISPATCH_ASK_REASONS = ['blocker', 'scope_exceeded', 'design_conflict'] as const;
export type DispatchAskReason = (typeof DISPATCH_ASK_REASONS)[number];

export interface DispatchMandate {
  readonly baseCommitSha: string | null;
  readonly allowPaths: readonly string[];
  readonly planRevision: number | null;
  readonly autoReview: AutoReviewPolicy;
}

export interface DispatchInboxPendingItem {
  readonly seq: number;
  readonly dispatchId: string;
  readonly title: string;
  readonly branch: string | null;
  readonly status: DispatchStatus;
  readonly priority: number;
  readonly eventKind: string;
  readonly updatedAt: string;
}

export interface DispatchInboxStatus {
  readonly chatId: string;
  readonly parkedCount: number;
  readonly pendingItems: readonly DispatchInboxPendingItem[];
  readonly humanHoldActive: boolean;
  readonly holdExpiresAt: string | null;
  readonly runningDispatchesCount: number;
}

export interface DispatchAutoReviewRelayInput {
  readonly dispatch: DispatchRecord;
  readonly baseCommitSha: string | null;
  readonly headCommitSha: string;
}

export interface DispatchAutoReviewRelayResult {
  readonly launchedDispatchIds: readonly string[];
  readonly skippedReason?: string;
}

export const DISPATCH_STALL_THRESHOLD_MS = 180_000;
export const DEFAULT_HUMAN_PRESENCE_TTL_MS = 15_000;
const MAX_HUMAN_PRESENCE_TTL_MS = 300_000;
const MAX_AUTO_READONLY_SUMMARY_CHARS = 4_000;
const GIT_TIMEOUT_MS = 5_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;

export interface DispatchEventEntry {
  readonly kind: string;
  readonly at: string;
  readonly summary?: string;
  readonly completionMode?: 'explicit' | 'auto_readonly_turn';
  readonly reportPath?: string;
  readonly questionId?: string;
  readonly question?: string;
  readonly reason?: string;
  readonly reply?: string;
  readonly body?: string;
  readonly addedAllowPaths?: readonly string[];
  readonly reviewDispatchIds?: readonly string[];
  readonly reviewForDispatchId?: string;
  readonly skippedReason?: string;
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
  readonly pendingQuestionReason: DispatchAskReason | null;
  readonly escalationReason: string | null;
  readonly activeInputId: string | null;
  readonly pendingWakeup: boolean;
  readonly lastEventKind: string | null;
  readonly wakeupSeq: number;
  readonly mandate: DispatchMandate | null;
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
  readonly pending_question_reason: string | null;
  readonly escalation_reason: string | null;
  readonly active_input_id: string | null;
  readonly pending_wakeup: number;
  readonly last_event_kind: string | null;
  readonly wakeup_seq: number;
  readonly wakeup_input_id: string | null;
  readonly wakeup_batch_seq: number | null;
  readonly mandate_json: string | null;
  readonly events_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SqliteOutboxRow {
  readonly seq: number;
  readonly parent_chat_id: string;
  readonly dispatch_id: string;
  readonly wakeup_seq: number;
  readonly priority: number;
  readonly event_kind: string;
  readonly payload_json: string;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly wakeup_input_id: string | null;
}

interface SqliteInboxJoinRow {
  readonly seq: number;
  readonly dispatch_id: string;
  readonly title: string;
  readonly branch: string | null;
  readonly status: string;
  readonly priority: number;
  readonly event_kind: string;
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

export function isAutoReviewPolicy(value: unknown): value is AutoReviewPolicy {
  return (
    typeof value === 'string' && (AUTO_REVIEW_POLICIES as readonly string[]).includes(value)
  );
}

export function isDispatchAskReason(value: unknown): value is DispatchAskReason {
  return (
    typeof value === 'string' && (DISPATCH_ASK_REASONS as readonly string[]).includes(value)
  );
}

export function normalizeAllowPaths(
  raw: readonly string[],
  fieldName = 'allowPaths'
): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || /[\0\r\n]/.test(entry)) {
      throw new CliHttpError(
        400,
        'invalid_request',
        `'${fieldName}' entries must be clean relative path strings.`
      );
    }
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    let normalized = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    while (normalized.startsWith('./')) {
      normalized = normalized.slice(2);
    }
    if (
      normalized === '' ||
      normalized.startsWith('/') ||
      /^[a-zA-Z]:\//.test(normalized) ||
      normalized === '.' ||
      normalized === '..'
    ) {
      throw new CliHttpError(
        400,
        'invalid_request',
        `'${fieldName}' entry '${trimmed}' must be a relative path without leading '/' or '..'.`
      );
    }
    const checkSegments = normalized.endsWith('/')
      ? normalized.slice(0, -1).split('/')
      : normalized.split('/');
    if (checkSegments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
      throw new CliHttpError(
        400,
        'invalid_request',
        `'${fieldName}' entry '${trimmed}' cannot contain '.' or '..' path segments.`
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export function parseAllowPathsInput(
  raw: unknown,
  fieldName = 'allowPaths'
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    if (/[\0\r\n]/.test(raw)) {
      throw new CliHttpError(
        400,
        'invalid_request',
        `'${fieldName}' cannot contain control characters.`
      );
    }
    return normalizeAllowPaths(raw.split(','), fieldName);
  }
  if (Array.isArray(raw)) {
    return normalizeAllowPaths(raw as readonly string[], fieldName);
  }
  throw new CliHttpError(
    400,
    'invalid_request',
    `'${fieldName}' must be a comma-separated string or array of relative path strings.`
  );
}

function matchSingleSegment(segment: string, pattern: string): boolean {
  let si = 0;
  let pi = 0;
  let starPi = -1;
  let starSi = 0;
  while (si < segment.length) {
    if (pi < pattern.length && pattern[pi] === segment[si]) {
      si += 1;
      pi += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi;
      pi += 1;
      starSi = si;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi += 1;
      si = starSi;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') {
    pi += 1;
  }
  return pi === pattern.length;
}

export function matchesAllowPath(relativePosixPath: string, pattern: string): boolean {
  const normalizedPath = relativePosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalizedPath === '') return false;
  if (pattern.endsWith('/')) {
    return normalizedPath.startsWith(pattern) && normalizedPath.length > pattern.length;
  }
  const pathSegs = normalizedPath.split('/');
  const patSegs = pattern.split('/');
  let dp = new Array<boolean>(pathSegs.length + 1).fill(false);
  dp[0] = true;
  for (let pi = 0; pi < patSegs.length; pi += 1) {
    const patSeg = patSegs[pi]!;
    const next = new Array<boolean>(pathSegs.length + 1).fill(false);
    if (patSeg === '**') {
      const requireAtLeastOne = pi === patSegs.length - 1 && patSegs.length > 1;
      if (requireAtLeastOne) {
        for (let si = 1; si <= pathSegs.length; si += 1) {
          next[si] = dp[si - 1]! || next[si - 1]!;
        }
      } else {
        for (let si = 0; si <= pathSegs.length; si += 1) {
          next[si] = dp[si]! || (si > 0 && next[si - 1]!);
        }
      }
    } else {
      for (let si = 1; si <= pathSegs.length; si += 1) {
        next[si] = dp[si - 1]! && matchSingleSegment(pathSegs[si - 1]!, patSeg);
      }
    }
    dp = next;
  }
  return dp[pathSegs.length] === true;
}

export function findDisallowedPaths(
  changedPaths: readonly string[],
  allowPaths: readonly string[]
): readonly string[] {
  if (allowPaths.length === 0) return [];
  const disallowed: string[] = [];
  for (const filePath of changedPaths) {
    if (!allowPaths.some((pattern) => matchesAllowPath(filePath, pattern))) {
      disallowed.push(filePath);
    }
  }
  return disallowed;
}

export function hasActiveMandate(mandate: DispatchMandate | null | undefined): boolean {
  return mandate !== null && mandate !== undefined && (mandate.allowPaths.length > 0 || mandate.autoReview !== 'none');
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

function runSafeGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      [
        '-C',
        cwd,
        '-c',
        'protocol.allow=never',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.quotePath=false',
        ...args
      ],
      {
        cwd,
        shell: false,
        timeout: timeoutMs,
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
        if (typeof errCode === 'number') {
          resolve({ code: errCode, stdout, stderr });
          return;
        }
        if ((error as { killed?: boolean }).killed) {
          resolve({ code: 124, stdout, stderr: stderr || 'Git command timed out.' });
          return;
        }
        resolve({ code: 1, stdout: stdout ?? '', stderr: error.message });
      }
    );
  });
}

export async function inspectGitWorktreeHead(worktreePath: string): Promise<string | null> {
  if (!existsSync(worktreePath)) return null;
  const res = await runSafeGit(worktreePath, ['rev-parse', '--verify', 'HEAD']);
  if (res.code !== 0) return null;
  const sha = res.stdout.trim();
  return sha === '' ? null : sha;
}

function canonicalOrResolved(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export async function inspectPrimaryMainBranchWorktree(
  directory: string
): Promise<{ readonly isMain: boolean; readonly branch: string | null }> {
  if (!existsSync(directory)) return { isMain: false, branch: null };
  const [revRes, branchRes] = await Promise.all([
    runSafeGit(directory, ['rev-parse', '--is-bare-repository', '--git-dir', '--git-common-dir']),
    runSafeGit(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  ]);
  if (revRes.code !== 0) return { isMain: false, branch: null };
  const parts = revRes.stdout.trim().split('\n');
  if (parts.length < 3) return { isMain: false, branch: null };
  const isBare = parts[0]!.trim();
  const gitDir = canonicalOrResolved(path.resolve(directory, parts[1]!.trim()));
  const gitCommonDir = canonicalOrResolved(path.resolve(directory, parts[2]!.trim()));
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
  return {
    isMain: isBare === 'false' && gitDir === gitCommonDir,
    branch
  };
}

function parseMandateJson(raw: string | null): DispatchMandate | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const baseCommitSha =
      typeof parsed.baseCommitSha === 'string' && parsed.baseCommitSha.trim() !== ''
        ? parsed.baseCommitSha.trim()
        : null;
    const allowPaths = Array.isArray(parsed.allowPaths)
      ? parsed.allowPaths.filter((item): item is string => typeof item === 'string')
      : [];
    const planRevision =
      typeof parsed.planRevision === 'number' && Number.isInteger(parsed.planRevision)
        ? parsed.planRevision
        : null;
    const autoReview: AutoReviewPolicy = isAutoReviewPolicy(parsed.autoReview)
      ? parsed.autoReview
      : 'none';
    return { baseCommitSha, allowPaths, planRevision, autoReview };
  } catch {
    return null;
  }
}

function parseAskReason(raw: string | null): DispatchAskReason | null {
  return isDispatchAskReason(raw) ? raw : null;
}

function getReviewForDispatchId(events: readonly DispatchEventEntry[]): string | undefined {
  for (const ev of events) {
    if (ev.kind === 'started' && typeof ev.reviewForDispatchId === 'string' && ev.reviewForDispatchId !== '') {
      return ev.reviewForDispatchId;
    }
  }
  return undefined;
}

function getLatestAutoReviewLaunch(
  events: readonly DispatchEventEntry[]
): readonly string[] | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.kind === 'sent' || ev.kind === 'replied') {
      return undefined;
    }
    if (
      ev.kind === 'auto_review_launched' &&
      Array.isArray(ev.reviewDispatchIds) &&
      ev.reviewDispatchIds.length > 0
    ) {
      return ev.reviewDispatchIds;
    }
  }
  return undefined;
}

function outboxPriorityForStatus(status: string): number {
  return status === 'waiting_answer' || status === 'escalated' ? 1 : 2;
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
    pendingQuestionReason: parseAskReason(row.pending_question_reason),
    escalationReason: row.escalation_reason,
    activeInputId: row.active_input_id,
    pendingWakeup: row.pending_wakeup === 1,
    lastEventKind: row.last_event_kind,
    wakeupSeq: row.wakeup_seq,
    mandate: parseMandateJson(row.mandate_json),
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
  readonly mandate?: DispatchMandate | null;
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

  if (hasActiveMandate(input.mandate)) {
    const mandate = input.mandate!;
    const allowedText =
      mandate.allowPaths.length > 0
        ? mandate.allowPaths.map((p) => `\`${p}\``).join(', ')
        : '(unrestricted)';
    lines.push(
      '',
      '## Immutable Mandate',
      `- Base Commit SHA: ${mandate.baseCommitSha ?? '(none)'}`,
      ...(mandate.planRevision === null ? [] : [`- Plan Revision: ${mandate.planRevision}`]),
      `- Auto-Review Policy: ${mandate.autoReview}`,
      `- Allowed Paths: ${allowedText}`,
      '- If any change requires editing files outside the allowed paths above, stop and request expansion via:',
      '  "$SIDERA_CLI" dispatch ask --reason scope_exceeded --question "<why these paths are needed and exact paths>" --json',
      '- Before calling `dispatch done`, ensure `git status` is clean, at least one new commit is created beyond the base commit, and all changed files stay within the allowed paths.'
    );
  }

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
  readonly isDispatchPlanSuperseded?: (dispatch: DispatchRecord) => Promise<boolean> | boolean;
  readonly onAutoReviewRelay?: (
    input: DispatchAutoReviewRelayInput
  ) => Promise<DispatchAutoReviewRelayResult>;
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
  flushPromise?: Promise<void>;
  flushRequestedAfter: boolean;
  bypassHoldRequestedAfter: boolean;
  consecutiveFailures: number;
}

interface HumanPresenceState {
  readonly humanActiveUntilMs: number;
  readonly draftActive: boolean;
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
  readonly #presenceByParent = new Map<string, HumanPresenceState>();
  readonly #dispatchLocks = new Map<string, Promise<void>>();
  #isWorktreeRemovalInProgress?: (directory: string | undefined) => boolean;
  #resolveProjectConventions?: (worktreePath: string) => Promise<string | null>;
  #onDispatchEvent?: (event: DispatchLifecycleEvent) => void | Promise<void>;
  #isDispatchPlanSuperseded?: (dispatch: DispatchRecord) => Promise<boolean> | boolean;
  #onAutoReviewRelay?: (
    input: DispatchAutoReviewRelayInput
  ) => Promise<DispatchAutoReviewRelayResult>;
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
    this.#isDispatchPlanSuperseded = options.isDispatchPlanSuperseded;
    this.#onAutoReviewRelay = options.onAutoReviewRelay;
  }

  setWorktreeRemovalGuard(guard: (directory: string | undefined) => boolean): void {
    this.#isWorktreeRemovalInProgress = guard;
  }

  setTaskSpaceHooks(hooks: {
    readonly resolveProjectConventions?: (worktreePath: string) => Promise<string | null>;
    readonly onDispatchEvent?: (event: DispatchLifecycleEvent) => void | Promise<void>;
    readonly isDispatchPlanSuperseded?: (dispatch: DispatchRecord) => Promise<boolean> | boolean;
  }): void {
    this.#resolveProjectConventions = hooks.resolveProjectConventions;
    this.#onDispatchEvent = hooks.onDispatchEvent;
    if (hooks.isDispatchPlanSuperseded !== undefined) {
      this.#isDispatchPlanSuperseded = hooks.isDispatchPlanSuperseded;
    }
  }

  setAutoReviewRelay(
    relay: (input: DispatchAutoReviewRelayInput) => Promise<DispatchAutoReviewRelayResult>
  ): void {
    this.#onAutoReviewRelay = relay;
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
    readonly mandate?: {
      readonly baseCommitSha?: string | null;
      readonly allowPaths?: readonly string[];
      readonly planRevision?: number | null;
      readonly autoReview?: AutoReviewPolicy;
    };
    readonly reviewForDispatchId?: string;
    readonly operationId?: string;
  }): Promise<DispatchRecord> {
    const allowPaths = normalizeAllowPaths(input.mandate?.allowPaths ?? [], 'allowPaths');
    const rawAutoReview = input.mandate?.autoReview ?? 'none';
    if (!isAutoReviewPolicy(rawAutoReview)) {
      throw new CliHttpError(
        400,
        'invalid_request',
        "'autoReview' must be one of: none, code, code+qa."
      );
    }
    const baseCommitSha =
      input.mandate?.baseCommitSha !== undefined
        ? input.mandate.baseCommitSha
        : await inspectGitWorktreeHead(input.worktreePath);
    const frozenMandate: DispatchMandate = {
      baseCommitSha,
      allowPaths,
      planRevision: input.mandate?.planRevision ?? null,
      autoReview: rawAutoReview
    };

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
      {
        kind: 'started',
        at: nowIso,
        inputId: activeInputId,
        ...(input.reviewForDispatchId === undefined
          ? {}
          : { reviewForDispatchId: input.reviewForDispatchId })
      }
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
              wakeup_seq, mandate_json, events_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 0, 'started', 0, ?, ?, ?, ?)`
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
            JSON.stringify(frozenMandate),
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
      mandate: frozenMandate,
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

      let headCommitSha: string | undefined;
      if (hasActiveMandate(dispatch.mandate)) {
        const mandate = dispatch.mandate!;
        // Gate 1: Clean worktree check
        const statusRes = await runSafeGit(dispatch.worktreePath, [
          'status',
          '--porcelain',
          '--untracked-files=normal'
        ]);
        if (statusRes.code !== 0) {
          throw new CliHttpError(
            409,
            'dirty_worktree',
            `Unable to verify clean git worktree (${statusRes.stderr.trim() || 'not a git worktree'}); commit or clean changes before calling dispatch done.`
          );
        }
        const dirtyLines = statusRes.stdout
          .split('\n')
          .map((line) => line.replace(/\r$/, ''))
          .filter((line) => line.length > 0);
        if (dirtyLines.length > 0) {
          const sample = dirtyLines
            .slice(0, 10)
            .map((line) => (line.length > 3 ? line.slice(3) : line.trim()));
          const overflow = dirtyLines.length > 10 ? ` (and ${dirtyLines.length - 10} more)` : '';
          throw new CliHttpError(
            409,
            'dirty_worktree',
            `Worktree has uncommitted or untracked changes: ${sample.join(', ')}${overflow}. Commit or clean them before calling dispatch done.`
          );
        }

        // Gate 2: New commit check
        const headRes = await runSafeGit(dispatch.worktreePath, ['rev-parse', '--verify', 'HEAD']);
        if (headRes.code !== 0 || headRes.stdout.trim() === '') {
          throw new CliHttpError(
            409,
            'no_commits_produced',
            'Worktree has no HEAD commit yet. Commit your changes before calling dispatch done.'
          );
        }
        headCommitSha = headRes.stdout.trim();
        if (mandate.baseCommitSha !== null && headCommitSha === mandate.baseCommitSha) {
          throw new CliHttpError(
            409,
            'no_commits_produced',
            `HEAD (${headCommitSha.slice(0, 12)}) matches mandate baseCommitSha; produce at least one new commit before calling dispatch done.`
          );
        }

        // Gate 3: Allowlist scope check
        if (mandate.allowPaths.length > 0 && mandate.baseCommitSha !== null) {
          const diffRes = await runSafeGit(dispatch.worktreePath, [
            'diff',
            '--name-only',
            `${mandate.baseCommitSha}..${headCommitSha}`
          ]);
          if (diffRes.code !== 0) {
            throw new CliHttpError(
              409,
              'mandate_scope_exceeded',
              `Unable to compute git diff for ${mandate.baseCommitSha.slice(0, 12)}..${headCommitSha.slice(0, 12)}.`
            );
          }
          const changedPaths = diffRes.stdout
            .split('\n')
            .map((line) => line.replace(/\r$/, '').trim())
            .filter(Boolean);
          const violations = findDisallowedPaths(changedPaths, mandate.allowPaths);
          if (violations.length > 0) {
            throw new CliHttpError(
              409,
              'mandate_scope_exceeded',
              `Changed files exceed mandate allowPaths: ${violations.join(', ')}. Revert out-of-scope changes or run "sidera dispatch ask --reason scope_exceeded --question \\"...\\"" to request expansion.`
            );
          }
        }

        // Gate 4: Plan superseded fence
        if (this.#isDispatchPlanSuperseded !== undefined) {
          const superseded = await this.#isDispatchPlanSuperseded(dispatch);
          if (superseded) {
            throw new CliHttpError(
              409,
              'mandate_plan_superseded',
              `Dispatch '${dispatch.dispatchId}' belongs to a superseded or cancelled task plan.`
            );
          }
        }
      }

      const isAutoReviewChild = getReviewForDispatchId(dispatch.events) !== undefined;
      const shouldTriggerAutoReview =
        !isAutoReviewChild &&
        dispatch.mandate !== null &&
        (dispatch.mandate.autoReview === 'code' || dispatch.mandate.autoReview === 'code+qa') &&
        headCommitSha !== undefined &&
        this.#onAutoReviewRelay !== undefined;

      const nowIso = this.#nowIso();
      const events: readonly DispatchEventEntry[] = [
        ...dispatch.events,
        {
          kind: 'done',
          at: nowIso,
          summary: finalSummary,
          ...(reportPath === null ? {} : { reportPath })
        }
      ];

      let shouldScheduleParent = false;
      this.#db.transaction(() => {
        this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'done',
                 summary = ?,
                 report_path = ?,
                 pending_question_id = NULL,
                 pending_question = NULL,
                 pending_question_reason = NULL,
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

        if (!shouldTriggerAutoReview) {
          const updatedRow = this.#db
            .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
            .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
          if (updatedRow !== undefined) {
            shouldScheduleParent = this.#enqueueOrReleaseReviewGroupInTx(updatedRow, nowIso);
          }
        }
      })();

      this.#detachWorkerWatcher(dispatch.workerChatId);

      if (shouldTriggerAutoReview && this.#onAutoReviewRelay !== undefined && !this.#closed) {
        const committed = this.getDispatch(dispatch.dispatchId)!;
        let relayResult: DispatchAutoReviewRelayResult;
        try {
          relayResult = await this.#onAutoReviewRelay({
            dispatch: committed,
            baseCommitSha: committed.mandate?.baseCommitSha ?? null,
            headCommitSha: headCommitSha!
          });
        } catch {
          relayResult = { launchedDispatchIds: [], skippedReason: 'auto_review_launch_failed' };
        }
        if (!this.#closed) {
          const relayNowIso = this.#nowIso();
          const launchedIds = relayResult.launchedDispatchIds.filter((id) => id.trim() !== '');
          this.#db.transaction(() => {
            const currentRow = this.#db
              .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
              .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
            if (currentRow === undefined || currentRow.status !== 'done' || currentRow.pending_wakeup !== 1) {
              return;
            }
            const currentEvents = parseEventsJson(currentRow.events_json);
            if (launchedIds.length > 0) {
              const nextEvents: readonly DispatchEventEntry[] = [
                ...currentEvents,
                { kind: 'auto_review_launched', at: relayNowIso, reviewDispatchIds: launchedIds }
              ];
              this.#db
                .prepare(
                  `UPDATE server_cli_dispatches
                   SET events_json = ?, updated_at = ?
                   WHERE dispatch_id = ?`
                )
                .run(JSON.stringify(nextEvents), relayNowIso, dispatch.dispatchId);

              const allSettled = launchedIds.every((rid) => {
                const child = this.#db
                  .prepare('SELECT status FROM server_cli_dispatches WHERE dispatch_id = ?')
                  .get(rid) as { readonly status: string } | undefined;
                return (
                  child === undefined ||
                  (child.status !== 'running' && child.status !== 'waiting_answer')
                );
              });
              if (allSettled) {
                const refreshedParent = this.#db
                  .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
                  .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
                if (refreshedParent !== undefined) {
                  this.#replaceOutboxRowForDispatchInTx(refreshedParent, relayNowIso);
                }
                for (const rid of launchedIds) {
                  const childRow = this.#db
                    .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
                    .get(rid) as SqliteDispatchRow | undefined;
                  if (childRow !== undefined && childRow.pending_wakeup === 1 && childRow.status !== 'stopped') {
                    this.#replaceOutboxRowForDispatchInTx(childRow, relayNowIso);
                  }
                }
                shouldScheduleParent = true;
              }
            } else {
              const skippedReason = relayResult.skippedReason ?? 'no_reviewer_role_configured';
              const note = `[auto_review_skipped: ${skippedReason}]`;
              const nextSummary = currentRow.summary ? `${currentRow.summary}\n${note}` : note;
              const nextEvents: readonly DispatchEventEntry[] = [
                ...currentEvents,
                { kind: 'auto_review_skipped', at: relayNowIso, skippedReason, summary: note }
              ];
              this.#db
                .prepare(
                  `UPDATE server_cli_dispatches
                   SET summary = ?, events_json = ?, updated_at = ?
                   WHERE dispatch_id = ?`
                )
                .run(nextSummary, JSON.stringify(nextEvents), relayNowIso, dispatch.dispatchId);
              const refreshedParent = this.#db
                .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
                .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
              if (refreshedParent !== undefined) {
                this.#replaceOutboxRowForDispatchInTx(refreshedParent, relayNowIso);
                shouldScheduleParent = true;
              }
            }
          })();
        }
      }

      if (shouldScheduleParent) {
        this.#scheduleParentWakeup(dispatch.parentChatId);
      }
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
    readonly reason?: DispatchAskReason;
  }): Promise<{ readonly dispatch: DispatchRecord; readonly questionId: string }> {
    const question = input.question.trim();
    if (question === '') {
      throw new CliHttpError(400, 'invalid_request', "'question' must be a non-empty string.");
    }
    const reason: DispatchAskReason = input.reason ?? 'blocker';
    if (!isDispatchAskReason(reason)) {
      throw new CliHttpError(
        400,
        'invalid_request',
        "'reason' must be one of: blocker, scope_exceeded, design_conflict."
      );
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
      const events: readonly DispatchEventEntry[] = [
        ...dispatch.events,
        { kind: 'waiting_answer', at: nowIso, reason, questionId, question }
      ];

      this.#db.transaction(() => {
        this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'waiting_answer',
                 pending_question_id = ?,
                 pending_question = ?,
                 pending_question_reason = ?,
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
          .run(questionId, question, reason, JSON.stringify(events), nowIso, dispatch.dispatchId);

        const updatedRow = this.#db
          .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
          .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
        if (updatedRow !== undefined) {
          this.#replaceOutboxRowForDispatchInTx(updatedRow, nowIso);
        }
      })();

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
    readonly addAllowPaths?: readonly string[];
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
    const requestedAddPaths =
      input.addAllowPaths !== undefined
        ? normalizeAllowPaths(input.addAllowPaths, 'addAllowPaths')
        : [];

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

      let nextMandate = dispatch.mandate;
      let addedAllowPaths: string[] = [];
      if (requestedAddPaths.length > 0) {
        const baseMandate: DispatchMandate = dispatch.mandate ?? {
          baseCommitSha: null,
          allowPaths: [],
          planRevision: null,
          autoReview: 'none'
        };
        const existingSet = new Set(baseMandate.allowPaths);
        addedAllowPaths = requestedAddPaths.filter((entry) => !existingSet.has(entry));
        nextMandate = {
          ...baseMandate,
          allowPaths: [...baseMandate.allowPaths, ...addedAllowPaths]
        };
      }

      const replyInputId =
        input.operationId !== undefined
          ? deterministicUuid(input.operationId, `dispatch-reply:${questionId}`)
          : randomUUID();
      const nowIso = this.#nowIso();
      const events: readonly DispatchEventEntry[] = [
        ...dispatch.events,
        {
          kind: 'replied',
          at: nowIso,
          questionId,
          reply: bodyText,
          ...(addedAllowPaths.length > 0 ? { addedAllowPaths } : {}),
          inputId: replyInputId
        }
      ];

      const updateRes = this.#db.transaction(() => {
        const res = this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'running',
                 pending_question_id = NULL,
                 pending_question = NULL,
                 pending_question_reason = NULL,
                 escalation_reason = NULL,
                 active_input_id = ?,
                 pending_wakeup = 0,
                 wakeup_input_id = NULL,
                 wakeup_batch_seq = NULL,
                 last_event_kind = 'replied',
                 mandate_json = ?,
                 events_json = ?,
                 updated_at = ?
             WHERE dispatch_id = ?
               AND pending_question_id = ?
               AND status != 'stopped'`
          )
          .run(
            replyInputId,
            nextMandate === null ? null : JSON.stringify(nextMandate),
            JSON.stringify(events),
            nowIso,
            dispatch.dispatchId,
            questionId
          );
        if (res.changes === 1) {
          this.#clearUndeliveredOutboxForDispatchInTx(dispatch.dispatchId);
        }
        return res;
      })();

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
        const mandateNotice =
          addedAllowPaths.length > 0
            ? `\n\n[Mandate Updated] Newly authorized allowPaths: ${addedAllowPaths.join(', ')}\nEffective allowPaths: ${nextMandate!.allowPaths.join(', ')}`
            : '';
        const formattedReply = `[Coordinator Reply to ${questionId}]\n\n${bodyText}${mandateNotice}`;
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
        this.#db.transaction(() => {
          this.#db
            .prepare(
              `UPDATE server_cli_dispatches
               SET status = 'running',
                   pending_question_id = NULL,
                   pending_question = NULL,
                   pending_question_reason = NULL,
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
          this.#clearUndeliveredOutboxForDispatchInTx(prevDispatch.dispatchId);
        })();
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
      let shouldScheduleParent = false;
      this.#db.transaction(() => {
        this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'stopped',
                 pending_question_id = NULL,
                 pending_question = NULL,
                 pending_question_reason = NULL,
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
        const stoppedRow = this.#db
          .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
          .get(dispatch.dispatchId) as SqliteDispatchRow | undefined;
        if (stoppedRow !== undefined) {
          shouldScheduleParent = this.#enqueueOrReleaseReviewGroupInTx(stoppedRow, nowIso);
        } else {
          this.#clearUndeliveredOutboxForDispatchInTx(dispatch.dispatchId);
        }
      })();
      if (shouldScheduleParent) {
        this.#scheduleParentWakeup(dispatch.parentChatId);
      }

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
      let releaseParentAfterForceStop = false;
      this.#db.transaction(() => {
        const res = this.#db
          .prepare(
            `UPDATE server_cli_dispatches
             SET status = 'stopped',
                 pending_question_id = NULL,
                 pending_question = NULL,
                 pending_question_reason = NULL,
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
        if (res.changes === 1) {
          const stoppedRow = this.#db
            .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
            .get(prevDispatch.dispatchId) as SqliteDispatchRow | undefined;
          if (stoppedRow !== undefined) {
            releaseParentAfterForceStop = this.#enqueueOrReleaseReviewGroupInTx(stoppedRow, nowIso);
          } else {
            this.#clearUndeliveredOutboxForDispatchInTx(prevDispatch.dispatchId);
          }
        }
      })();
      this.#detachWorkerWatcher(workerChatId);
      if (releaseParentAfterForceStop) {
        this.#scheduleParentWakeup(prevDispatch.parentChatId);
      }

      return async () => {
        if (this.#closed) return;
        await this.#withDispatchLock(prevRow.dispatch_id, async () => {
          if (this.#closed) return;
          const res = this.#db.transaction(() => {
            const restored = this.#db
              .prepare(
                `UPDATE server_cli_dispatches
                 SET status = ?,
                     pending_question_id = ?,
                     pending_question = ?,
                     pending_question_reason = ?,
                     escalation_reason = ?,
                     active_input_id = ?,
                     pending_wakeup = ?,
                     last_event_kind = ?,
                     wakeup_input_id = ?,
                     wakeup_batch_seq = ?,
                     mandate_json = ?,
                     events_json = ?,
                     updated_at = ?
                 WHERE dispatch_id = ? AND status = 'stopped' AND updated_at = ?`
              )
              .run(
                prevRow.status,
                prevRow.pending_question_id,
                prevRow.pending_question,
                prevRow.pending_question_reason,
                prevRow.escalation_reason,
                prevRow.active_input_id,
                prevRow.pending_wakeup,
                prevRow.last_event_kind,
                prevRow.wakeup_input_id,
                prevRow.wakeup_batch_seq,
                prevRow.mandate_json,
                prevRow.events_json,
                prevRow.updated_at,
                prevRow.dispatch_id,
                nowIso
              );
            if (restored.changes === 1 && prevRow.pending_wakeup === 1) {
              this.#enqueueOrReleaseReviewGroupInTx(prevRow, this.#nowIso());
            }
            return restored;
          })();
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
    const res = this.#db.transaction(() => {
      const restored = this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET status = ?,
               pending_question_id = ?,
               pending_question = ?,
               pending_question_reason = ?,
               escalation_reason = ?,
               active_input_id = ?,
               pending_wakeup = ?,
               last_event_kind = ?,
               wakeup_input_id = ?,
               wakeup_batch_seq = ?,
               mandate_json = ?,
               events_json = ?,
               updated_at = ?
           WHERE dispatch_id = ? AND status = 'running' AND active_input_id = ?`
        )
        .run(
          prevRow.status,
          prevRow.pending_question_id,
          prevRow.pending_question,
          prevRow.pending_question_reason,
          prevRow.escalation_reason,
          prevRow.active_input_id,
          prevRow.pending_wakeup,
          prevRow.last_event_kind,
          prevRow.wakeup_input_id,
          prevRow.wakeup_batch_seq,
          prevRow.mandate_json,
          prevRow.events_json,
          prevRow.updated_at,
          prevRow.dispatch_id,
          expectedActiveInputId
        );
      if (restored.changes === 1 && prevRow.pending_wakeup === 1) {
        this.#enqueueOrReleaseReviewGroupInTx(prevRow, this.#nowIso());
      }
      return restored;
    })();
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

  reportHumanPresence(
    chatId: string,
    input: {
      readonly active: boolean;
      readonly reason?: 'typing' | 'message_sent' | 'idle';
      readonly ttlMs?: number;
    }
  ): DispatchInboxStatus {
    if (this.#closed) {
      return {
        chatId,
        parkedCount: 0,
        pendingItems: [],
        humanHoldActive: false,
        holdExpiresAt: null,
        runningDispatchesCount: 0
      };
    }
    const now = this.#now();
    if (input.active) {
      const ttlMs =
        input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
          ? Math.min(MAX_HUMAN_PRESENCE_TTL_MS, Math.floor(input.ttlMs))
          : DEFAULT_HUMAN_PRESENCE_TTL_MS;
      const prev = this.#presenceByParent.get(chatId);
      const nextUntil = Math.max(prev?.humanActiveUntilMs ?? 0, now + ttlMs);
      const draftActive =
        input.reason === 'typing'
          ? true
          : input.reason === 'message_sent'
            ? false
            : (prev?.draftActive ?? false);
      this.#presenceByParent.set(chatId, {
        humanActiveUntilMs: nextUntil,
        draftActive
      });
    } else {
      this.#presenceByParent.delete(chatId);
      const hasPending = this.#db
        .prepare(
          'SELECT 1 AS present FROM server_cli_wakeup_outbox WHERE parent_chat_id = ? AND delivered_at IS NULL LIMIT 1'
        )
        .get(chatId) as { readonly present: number } | undefined;
      if (hasPending !== undefined) {
        this.#scheduleParentWakeup(chatId);
      }
    }
    return this.getInboxStatus(chatId);
  }

  getInboxStatus(chatId: string): DispatchInboxStatus {
    if (this.#closed) {
      return {
        chatId,
        parkedCount: 0,
        pendingItems: [],
        humanHoldActive: false,
        holdExpiresAt: null,
        runningDispatchesCount: 0
      };
    }
    const rows = this.#db
      .prepare(
        `SELECT o.seq, o.dispatch_id, d.title, d.branch, d.status, o.priority, o.event_kind, d.updated_at
         FROM server_cli_wakeup_outbox o
         INNER JOIN server_cli_dispatches d
           ON d.dispatch_id = o.dispatch_id
          AND d.wakeup_seq = o.wakeup_seq
          AND d.pending_wakeup = 1
         WHERE o.parent_chat_id = ? AND o.delivered_at IS NULL
         ORDER BY o.priority ASC, o.seq ASC`
      )
      .all(chatId) as SqliteInboxJoinRow[];
    const pendingItems: DispatchInboxPendingItem[] = rows.map((row) => ({
      seq: row.seq,
      dispatchId: row.dispatch_id,
      title: row.title,
      branch: row.branch,
      status: row.status as DispatchStatus,
      priority: row.priority,
      eventKind: row.event_kind,
      updatedAt: row.updated_at
    }));
    const runningRow = this.#db
      .prepare(
        "SELECT COUNT(*) AS count FROM server_cli_dispatches WHERE parent_chat_id = ? AND status = 'running'"
      )
      .get(chatId) as { readonly count: number };
    const holdUntil = this.#humanHoldUntilMs(chatId);
    const humanHoldActive = holdUntil !== null;
    return {
      chatId,
      parkedCount: pendingItems.length,
      pendingItems,
      humanHoldActive,
      holdExpiresAt: humanHoldActive ? new Date(holdUntil).toISOString() : null,
      runningDispatchesCount: runningRow.count
    };
  }

  async flushInboxNow(chatId: string): Promise<DispatchInboxStatus> {
    if (this.#closed) {
      return this.getInboxStatus(chatId);
    }
    this.#presenceByParent.delete(chatId);
    const state = this.#ensureParentState(chatId);
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    state.consecutiveFailures = 0;
    if (state.flushing) {
      state.flushRequestedAfter = true;
      state.bypassHoldRequestedAfter = true;
      if (state.flushPromise !== undefined) {
        await state.flushPromise.catch(() => undefined);
      }
      if (!this.#closed && !state.flushing) {
        const hasMore = this.#db
          .prepare(
            'SELECT 1 AS present FROM server_cli_wakeup_outbox WHERE parent_chat_id = ? AND delivered_at IS NULL LIMIT 1'
          )
          .get(chatId) as { readonly present: number } | undefined;
        if (hasMore !== undefined) {
          await this.#flushParentWakeups(chatId, { bypassHold: true });
        }
      }
    } else {
      await this.#flushParentWakeups(chatId, { bypassHold: true });
    }
    return this.getInboxStatus(chatId);
  }

  async recordHumanDirectMessage(input: {
    readonly chatId: string;
    readonly inputId: string;
    readonly text: string;
  }): Promise<DispatchRecord | undefined> {
    if (this.#closed) return undefined;
    const found = this.findByWorkerChatId(input.chatId);
    if (found === undefined) return undefined;
    return this.#withDispatchLock(found.dispatchId, async () => {
      if (this.#closed) return undefined;
      const dispatch = this.getDispatch(found.dispatchId);
      if (dispatch === undefined) return undefined;
      if (
        dispatch.events.some(
          (ev) => ev.kind === 'human_direct_message' && ev.inputId === input.inputId
        )
      ) {
        return dispatch;
      }
      const nowIso = this.#nowIso();
      const events: readonly DispatchEventEntry[] = [
        ...dispatch.events,
        {
          kind: 'human_direct_message',
          at: nowIso,
          inputId: input.inputId,
          summary: truncateBounded(input.text, 240)
        }
      ];
      this.#db
        .prepare(
          `UPDATE server_cli_dispatches
           SET events_json = ?, updated_at = ?
           WHERE dispatch_id = ?`
        )
        .run(JSON.stringify(events), nowIso, dispatch.dispatchId);
      return this.getDispatch(dispatch.dispatchId);
    });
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

    // Backfill any pre-existing pending_wakeup = 1 dispatches into server_cli_wakeup_outbox.
    this.#db.transaction(() => {
      const pendingRows = this.#db
        .prepare(
          `SELECT * FROM server_cli_dispatches
           WHERE pending_wakeup = 1
           ORDER BY updated_at ASC, dispatch_id ASC`
        )
        .all() as SqliteDispatchRow[];
      const heldIds = new Set<string>();
      for (const row of pendingRows) {
        const launchIds = getLatestAutoReviewLaunch(parseEventsJson(row.events_json));
        if (launchIds === undefined) continue;
        const statuses = launchIds.map((rid) => {
          const child = this.#db
            .prepare('SELECT status FROM server_cli_dispatches WHERE dispatch_id = ?')
            .get(rid) as { readonly status: string } | undefined;
          return { rid, status: child?.status };
        });
        if (statuses.some((s) => s.status === 'running' || s.status === 'waiting_answer')) {
          heldIds.add(row.dispatch_id);
          for (const s of statuses) {
            if (s.status === 'done' || s.status === 'escalated') {
              heldIds.add(s.rid);
            }
          }
        }
      }
      const insertStmt = this.#db.prepare(
        `INSERT OR IGNORE INTO server_cli_wakeup_outbox (
           parent_chat_id, dispatch_id, wakeup_seq, priority, event_kind,
           payload_json, created_at, wakeup_input_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const row of pendingRows) {
        if (heldIds.has(row.dispatch_id)) continue;
        const frozenInputId =
          row.wakeup_input_id !== null && row.wakeup_batch_seq === row.wakeup_seq
            ? row.wakeup_input_id
            : null;
        insertStmt.run(
          row.parent_chat_id,
          row.dispatch_id,
          row.wakeup_seq,
          outboxPriorityForStatus(row.status),
          row.last_event_kind ?? row.status,
          JSON.stringify(this.#buildOutboxPayload(row)),
          row.updated_at,
          frozenInputId
        );
      }
    })();

    const pendingParents = this.#db
      .prepare(
        'SELECT DISTINCT parent_chat_id FROM server_cli_wakeup_outbox WHERE delivered_at IS NULL'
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
    this.#presenceByParent.clear();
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
            let shouldScheduleParent = false;
            const completedUpdate = this.#db.transaction(() => {
              const res = this.#db
                .prepare(
                  `UPDATE server_cli_dispatches
                   SET status = 'done',
                       summary = ?,
                       pending_question_id = NULL,
                       pending_question = NULL,
                       pending_question_reason = NULL,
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
              if (res.changes > 0) {
                const updatedRow = this.#db
                  .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
                  .get(latestAgain.dispatchId) as SqliteDispatchRow | undefined;
                if (updatedRow !== undefined) {
                  shouldScheduleParent = this.#enqueueOrReleaseReviewGroupInTx(updatedRow, nowIso);
                }
              }
              return res;
            })();

            this.#detachWorkerWatcher(workerChatId);
            if (completedUpdate.changes > 0) {
              if (shouldScheduleParent) {
                this.#scheduleParentWakeup(latestAgain.parentChatId);
              }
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

        let shouldScheduleParent = false;
        const updated = this.#db.transaction(() => {
          const res = this.#db
            .prepare(
              `UPDATE server_cli_dispatches
               SET status = 'escalated',
                   escalation_reason = ?,
                   pending_question_id = NULL,
                   pending_question = NULL,
                   pending_question_reason = NULL,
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
          if (res.changes > 0) {
            const updatedRow = this.#db
              .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
              .get(latestAgain.dispatchId) as SqliteDispatchRow | undefined;
            if (updatedRow !== undefined) {
              shouldScheduleParent = this.#enqueueOrReleaseReviewGroupInTx(updatedRow, nowIso);
            }
          }
          return res;
        })();

        this.#detachWorkerWatcher(workerChatId);
        if (updated.changes > 0) {
          if (shouldScheduleParent) {
            this.#scheduleParentWakeup(latestAgain.parentChatId);
          }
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

  #ensureParentState(parentChatId: string): ParentCoalesceState {
    let state = this.#parentStates.get(parentChatId);
    if (state === undefined) {
      state = {
        flushing: false,
        flushRequestedAfter: false,
        bypassHoldRequestedAfter: false,
        consecutiveFailures: 0
      };
      this.#parentStates.set(parentChatId, state);
    }
    return state;
  }

  #humanHoldUntilMs(parentChatId: string): number | null {
    const entry = this.#presenceByParent.get(parentChatId);
    if (entry === undefined) return null;
    if (this.#now() >= entry.humanActiveUntilMs) {
      this.#presenceByParent.delete(parentChatId);
      return null;
    }
    return entry.humanActiveUntilMs;
  }

  #buildOutboxPayload(row: SqliteDispatchRow): Record<string, unknown> {
    return {
      status: row.status,
      ...(row.pending_question_id === null ? {} : { questionId: row.pending_question_id }),
      ...(row.pending_question_reason === null ? {} : { reason: row.pending_question_reason }),
      ...(row.escalation_reason === null ? {} : { escalationReason: row.escalation_reason })
    };
  }

  #clearUndeliveredOutboxForDispatchInTx(dispatchId: string): void {
    this.#db
      .prepare('DELETE FROM server_cli_wakeup_outbox WHERE dispatch_id = ? AND delivered_at IS NULL')
      .run(dispatchId);
  }

  #replaceOutboxRowForDispatchInTx(row: SqliteDispatchRow, createdAt: string): void {
    this.#clearUndeliveredOutboxForDispatchInTx(row.dispatch_id);
    const frozenInputId =
      row.wakeup_input_id !== null && row.wakeup_batch_seq === row.wakeup_seq
        ? row.wakeup_input_id
        : null;
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO server_cli_wakeup_outbox (
           parent_chat_id, dispatch_id, wakeup_seq, priority, event_kind,
           payload_json, created_at, wakeup_input_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.parent_chat_id,
        row.dispatch_id,
        row.wakeup_seq,
        outboxPriorityForStatus(row.status),
        row.last_event_kind ?? row.status,
        JSON.stringify(this.#buildOutboxPayload(row)),
        createdAt,
        frozenInputId
      );
  }

  #hasUnfinishedAutoReviewChildrenInTx(row: SqliteDispatchRow): boolean {
    const launchIds = getLatestAutoReviewLaunch(parseEventsJson(row.events_json));
    if (launchIds === undefined) return false;
    return launchIds.some((rid) => {
      const child = this.#db
        .prepare('SELECT status FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(rid) as { readonly status: string } | undefined;
      return child !== undefined && (child.status === 'running' || child.status === 'waiting_answer');
    });
  }

  #enqueueOrReleaseReviewGroupInTx(row: SqliteDispatchRow, nowIso: string): boolean {
    const reviewForDispatchId = getReviewForDispatchId(parseEventsJson(row.events_json));
    if (reviewForDispatchId === undefined) {
      if (row.status === 'stopped') {
        this.#clearUndeliveredOutboxForDispatchInTx(row.dispatch_id);
        return false;
      }
      if (row.status === 'done' && this.#hasUnfinishedAutoReviewChildrenInTx(row)) {
        return false;
      }
      this.#replaceOutboxRowForDispatchInTx(row, nowIso);
      return true;
    }

    if (row.status === 'stopped') {
      this.#clearUndeliveredOutboxForDispatchInTx(row.dispatch_id);
    }
    const parentRow = this.#db
      .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
      .get(reviewForDispatchId) as SqliteDispatchRow | undefined;
    if (parentRow === undefined || parentRow.pending_wakeup !== 1) {
      if (row.status !== 'stopped' && row.pending_wakeup === 1) {
        this.#replaceOutboxRowForDispatchInTx(row, nowIso);
        return true;
      }
      return false;
    }
    const launchIds = getLatestAutoReviewLaunch(parseEventsJson(parentRow.events_json));
    if (launchIds === undefined) {
      // Parent markDone is still inside onAutoReviewRelay; its post-relay commit releases the group.
      return false;
    }
    const allSettled = launchIds.every((rid) => {
      const child = this.#db
        .prepare('SELECT status FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(rid) as { readonly status: string } | undefined;
      return (
        child === undefined || (child.status !== 'running' && child.status !== 'waiting_answer')
      );
    });
    if (!allSettled) {
      return false;
    }

    this.#replaceOutboxRowForDispatchInTx(parentRow, nowIso);
    for (const rid of launchIds) {
      const childRow = this.#db
        .prepare('SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?')
        .get(rid) as SqliteDispatchRow | undefined;
      if (childRow !== undefined && childRow.pending_wakeup === 1 && childRow.status !== 'stopped') {
        this.#replaceOutboxRowForDispatchInTx(childRow, nowIso);
      }
    }
    return true;
  }

  #scheduleParentWakeup(parentChatId: string): void {
    if (this.#closed) return;
    const state = this.#ensureParentState(parentChatId);
    state.consecutiveFailures = 0;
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

  #freezeOutboxBatch(
    entries: readonly { readonly outbox: SqliteOutboxRow; readonly dispatch: SqliteDispatchRow }[],
    parentChatId: string
  ): string {
    const wakeupInputId = deterministicUuid(
      `${parentChatId}:${entries.map((e) => `${e.dispatch.dispatch_id}@${e.dispatch.wakeup_seq}`).join(',')}`,
      'dispatch-wakeup'
    );
    const freezeDispatchStmt = this.#db.prepare(
      `UPDATE server_cli_dispatches
       SET wakeup_input_id = ?, wakeup_batch_seq = ?
       WHERE dispatch_id = ? AND wakeup_seq = ? AND pending_wakeup = 1 AND wakeup_input_id IS NULL`
    );
    const freezeOutboxStmt = this.#db.prepare(
      `UPDATE server_cli_wakeup_outbox
       SET wakeup_input_id = ?
       WHERE seq = ? AND delivered_at IS NULL AND wakeup_input_id IS NULL`
    );
    this.#db.transaction(() => {
      for (const entry of entries) {
        freezeDispatchStmt.run(
          wakeupInputId,
          entry.dispatch.wakeup_seq,
          entry.dispatch.dispatch_id,
          entry.dispatch.wakeup_seq
        );
        freezeOutboxStmt.run(wakeupInputId, entry.outbox.seq);
      }
    })();
    return wakeupInputId;
  }

  async #flushParentWakeups(
    parentChatId: string,
    options: { readonly bypassHold?: boolean } = {}
  ): Promise<void> {
    if (this.#closed) return;
    const state =
      options.bypassHold === true
        ? this.#ensureParentState(parentChatId)
        : this.#parentStates.get(parentChatId);
    if (state === undefined || state.flushing) return;

    state.flushing = true;
    state.flushRequestedAfter = false;
    state.bypassHoldRequestedAfter = false;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }

    let flushSucceeded = false;
    let scheduleBackoffMs: number | undefined;
    let scheduleHoldMs: number | undefined;

    const runPromise = (async () => {
      try {
        const outboxRows = this.#db
          .prepare(
            `SELECT * FROM server_cli_wakeup_outbox
             WHERE parent_chat_id = ? AND delivered_at IS NULL
             ORDER BY priority ASC, seq ASC`
          )
          .all(parentChatId) as SqliteOutboxRow[];

        const validEntries: Array<{
          readonly outbox: SqliteOutboxRow;
          readonly dispatch: SqliteDispatchRow;
        }> = [];
        const staleSeqs: number[] = [];
        const selectDispatchStmt = this.#db.prepare(
          'SELECT * FROM server_cli_dispatches WHERE dispatch_id = ?'
        );
        for (const outbox of outboxRows) {
          const dispatchRow = selectDispatchStmt.get(outbox.dispatch_id) as
            | SqliteDispatchRow
            | undefined;
          if (
            dispatchRow === undefined ||
            dispatchRow.pending_wakeup !== 1 ||
            dispatchRow.wakeup_seq !== outbox.wakeup_seq
          ) {
            staleSeqs.push(outbox.seq);
            continue;
          }
          validEntries.push({ outbox, dispatch: dispatchRow });
        }
        if (staleSeqs.length > 0) {
          const nowIso = this.#nowIso();
          const placeholders = staleSeqs.map(() => '?').join(', ');
          this.#db
            .prepare(
              `UPDATE server_cli_wakeup_outbox
               SET delivered_at = ?
               WHERE parent_chat_id = ? AND delivered_at IS NULL AND seq IN (${placeholders})`
            )
            .run(nowIso, parentChatId, ...staleSeqs);
        }

        if (validEntries.length === 0) {
          flushSucceeded = true;
          state.consecutiveFailures = 0;
          return;
        }

        if (options.bypassHold !== true) {
          const holdUntil = this.#humanHoldUntilMs(parentChatId);
          if (holdUntil !== null) {
            const remainingHoldMs = Math.max(0, holdUntil - this.#now());
            scheduleHoldMs = remainingHoldMs + 50;
            this.#uiEvents.publish({
              type: 'chats.changed',
              chatId: parentChatId,
              reason: 'inbox_parked'
            });
            return;
          }
        }

        const frozenEntry = validEntries.find((e) => e.outbox.wakeup_input_id !== null);
        let batchEntries: readonly {
          readonly outbox: SqliteOutboxRow;
          readonly dispatch: SqliteDispatchRow;
        }[];
        let wakeupInputId: string;

        if (frozenEntry !== undefined) {
          const frozenInputId = frozenEntry.outbox.wakeup_input_id!;
          batchEntries = validEntries.filter((e) => e.outbox.wakeup_input_id === frozenInputId);
          wakeupInputId = frozenInputId;
        } else {
          batchEntries = validEntries;
          wakeupInputId = this.#freezeOutboxBatch(batchEntries, parentChatId);
        }

        const deliveredThroughSeq = Math.max(...batchEntries.map((e) => e.outbox.seq));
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
          this.#settleWakeupBatch(parentChatId, batchEntries, deliveredThroughSeq);
          flushSucceeded = true;
          state.consecutiveFailures = 0;
          return;
        }

        const wakeupText = this.#formatWakeupMessage(
          parentChatId,
          batchEntries.map((e) => mapDispatchRow(e.dispatch)),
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
            this.#settleWakeupBatch(parentChatId, batchEntries, deliveredThroughSeq);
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

        this.#settleWakeupBatch(parentChatId, batchEntries, deliveredThroughSeq);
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
        state.flushPromise = undefined;
        state.firstEventAtMs = undefined;
        if (!this.#closed) {
          if (state.bypassHoldRequestedAfter) {
            state.bypassHoldRequestedAfter = false;
            state.flushRequestedAfter = false;
            state.timer = setTimeout(() => {
              void this.#flushParentWakeups(parentChatId, { bypassHold: true });
            }, 0);
            state.timer.unref?.();
          } else if (scheduleHoldMs !== undefined) {
            state.timer = setTimeout(() => {
              void this.#flushParentWakeups(parentChatId);
            }, scheduleHoldMs);
            state.timer.unref?.();
          } else if (flushSucceeded) {
            const remaining = this.#db
              .prepare(
                'SELECT 1 AS present FROM server_cli_wakeup_outbox WHERE parent_chat_id = ? AND delivered_at IS NULL LIMIT 1'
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
    })();

    state.flushPromise = runPromise;
    await runPromise;
  }

  #settleWakeupBatch(
    parentChatId: string,
    entries: readonly { readonly outbox: SqliteOutboxRow; readonly dispatch: SqliteDispatchRow }[],
    deliveredThroughSeq: number
  ): void {
    if (entries.length === 0) return;
    const nowIso = this.#nowIso();
    const clearDispatchStmt = this.#db.prepare(
      `UPDATE server_cli_dispatches
       SET pending_wakeup = 0,
           wakeup_input_id = NULL,
           wakeup_batch_seq = NULL
       WHERE dispatch_id = ? AND wakeup_seq = ?`
    );
    const seqs = entries.map((e) => e.outbox.seq);
    const placeholders = seqs.map(() => '?').join(', ');
    const settleOutboxStmt = this.#db.prepare(
      `UPDATE server_cli_wakeup_outbox
       SET delivered_at = ?
       WHERE parent_chat_id = ?
         AND delivered_at IS NULL
         AND seq <= ?
         AND seq IN (${placeholders})`
    );
    this.#db.transaction(() => {
      for (const entry of entries) {
        clearDispatchStmt.run(entry.dispatch.dispatch_id, entry.dispatch.wakeup_seq);
      }
      settleOutboxStmt.run(nowIso, parentChatId, deliveredThroughSeq, ...seqs);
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
        const reason = item.pendingQuestionReason ?? 'blocker';
        const handBackTag = reason !== 'blocker' ? ` [HAND-BACK · ${reason}]` : '';
        const addPathsHint = reason === 'scope_exceeded' ? ' [--add-allow-paths "<paths>"]' : '';
        bodyBlocks.push(
          `[${idx}] WAITING_ANSWER${handBackTag} · ${item.dispatchId} (questionId: ${qId}) — ${item.title} (branch: ${branchText})`,
          `    Question: ${formatIndentedValue(item.pendingQuestion ?? '')}`,
          `    Reply: "$SIDERA_CLI" dispatch reply --id ${qId} --body "<your answer>"${addPathsHint} --json`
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

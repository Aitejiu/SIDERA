import type {
  ChatInput,
  ChatInputStatus,
  ChatLocalCommandHelpCommand,
  ChatLocalCommandResult,
  ChatRecord,
  ChatTurnChangesSummary,
  ExecutionContextUsage,
  ExecutionState,
  NativeSessionRef
} from './types.js';
import type { ActiveContextUsage } from './ContextUsageRing.js';
import { extractTurnChangesSummary } from './diffUtils.js';
import { buildExecutionTrace } from './trace.js';
import type { ExecutionTrace } from './trace.js';

export interface ToolActivity {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly ok: boolean | null;
}

export type ApprovalRecordStatus = 'pending' | 'replied' | 'rejected' | 'unknown';

export interface ApprovalPrompt {
  readonly requestId: string;
  readonly status: ApprovalRecordStatus;
  readonly action: string | null;
  readonly resources: readonly string[];
  readonly message: string | null;
}

export interface AssistantTurn {
  readonly executionId: string;
  readonly text: string;
  readonly fromStreamGap: boolean;
  readonly reasoning: string;
  readonly tools: readonly ToolActivity[];
  readonly approval: ApprovalPrompt | null;
  readonly approvalRecord: ApprovalPrompt | null;
  readonly terminalOutcome: string | null;
  readonly trace: ExecutionTrace;
  readonly isRunning: boolean;
  readonly turnChangesSummary: ChatTurnChangesSummary | null;
}

export interface ChatTurn {
  readonly input: ChatInput;
  readonly assistant: AssistantTurn | null;
}

export interface ChatTimeline {
  readonly turns: readonly ChatTurn[];
  readonly pausedReason: string | null;
  readonly hasUnknown: boolean;
}

/** Preserve the original model-read condition: only turns with loaded trace records. */
export function modelReadExecutionIds(turns: readonly ChatTurn[]): readonly string[] {
  return [
    ...new Set(
      turns.flatMap((turn) =>
        turn.assistant !== null && turn.assistant.trace.recordCount > 0
          ? [turn.assistant.executionId]
          : []
      )
    )
  ].sort();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function recordData(record: ChatRecord): Readonly<Record<string, unknown>> {
  return record.data && typeof record.data === 'object' ? record.data : {};
}

const LOCAL_COMMAND_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INPUT_STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'preparing',
  'accepted',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'unknown',
  'withdrawn',
  'rejected'
]);
const EXECUTION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'waiting',
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'unknown'
]);
const EXPECTED_HELP_COMMANDS: readonly ChatLocalCommandHelpCommand[] = [
  { name: '/help', usage: '/help' },
  { name: '/status', usage: '/status' },
  { name: '/cd', usage: '/cd <path>' }
];

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

export interface ParsedLocalCommandRecord {
  readonly chatId: string;
  readonly commandId: string;
  readonly command: 'help' | 'status';
  readonly result: ChatLocalCommandResult;
}

function parseHelpResult(
  value: Record<string, unknown>
): ChatLocalCommandResult | undefined {
  if (!exactKeys(value, ['command', 'commands']) || value.command !== 'help') return undefined;
  if (!Array.isArray(value.commands) || value.commands.length !== EXPECTED_HELP_COMMANDS.length) {
    return undefined;
  }
  for (let index = 0; index < EXPECTED_HELP_COMMANDS.length; index += 1) {
    const entry = plainObject(value.commands[index]);
    const expected = EXPECTED_HELP_COMMANDS[index]!;
    if (
      entry === undefined ||
      !exactKeys(entry, ['name', 'usage']) ||
      entry.name !== expected.name ||
      entry.usage !== expected.usage
    ) {
      return undefined;
    }
  }
  return {
    command: 'help',
    commands: EXPECTED_HELP_COMMANDS.map((command) => ({ ...command }))
  };
}

function parseStatusResult(
  value: Record<string, unknown>
): ChatLocalCommandResult | undefined {
  if (
    !exactKeys(value, [
      'command',
      'directory',
      'queuePaused',
      'pendingCount',
      'current',
      'nativeSession',
      'modelOverride',
      'thinkingOverride'
    ]) ||
    value.command !== 'status' ||
    (value.directory !== null && typeof value.directory !== 'string') ||
    typeof value.queuePaused !== 'boolean' ||
    typeof value.pendingCount !== 'number' ||
    !Number.isSafeInteger(value.pendingCount) ||
    value.pendingCount < 0 ||
    (value.nativeSession !== 'recorded' && value.nativeSession !== 'none') ||
    typeof value.modelOverride !== 'boolean' ||
    typeof value.thinkingOverride !== 'boolean'
  ) {
    return undefined;
  }
  let current: {
    kind: ChatInput['kind'];
    status: ChatInputStatus;
    executionState?: ExecutionState;
  } | null = null;
  if (value.current !== null) {
    const raw = plainObject(value.current);
    if (
      raw === undefined ||
      !exactKeys(raw, ['kind', 'status', 'executionState']) ||
      (raw.kind !== 'message' && raw.kind !== 'directory_command') ||
      typeof raw.status !== 'string' ||
      !INPUT_STATUSES.has(raw.status) ||
      (raw.executionState !== undefined &&
        (typeof raw.executionState !== 'string' ||
          !EXECUTION_STATES.has(raw.executionState)))
    ) {
      return undefined;
    }
    current = {
      kind: raw.kind,
      status: raw.status as ChatInputStatus,
      ...(raw.executionState === undefined
        ? {}
        : { executionState: raw.executionState as ExecutionState })
    };
  }
  return {
    command: 'status',
    directory: value.directory,
    queuePaused: value.queuePaused,
    pendingCount: value.pendingCount,
    current,
    nativeSession: value.nativeSession,
    modelOverride: value.modelOverride,
    thinkingOverride: value.thinkingOverride
  };
}

/** Strict public-record parser; foreign or malformed local rows are ignored. */
export function parseLocalCommandRecord(record: ChatRecord): ParsedLocalCommandRecord | null {
  if (
    !exactKeys(record as unknown as Record<string, unknown>, [
      'chatId',
      'sequence',
      'kind',
      'data',
      'createdAt'
    ]) ||
    record.kind !== 'local_command' ||
    typeof record.chatId !== 'string' ||
    record.chatId === '' ||
    !Number.isSafeInteger(record.sequence) ||
    record.sequence < 1 ||
    typeof record.createdAt !== 'string' ||
    record.createdAt === '' ||
    record.executionId !== undefined ||
    record.runtimeSequence !== undefined
  ) {
    return null;
  }
  const data = plainObject(record.data);
  if (
    data === undefined ||
    !exactKeys(data, ['schema', 'commandId', 'command', 'result']) ||
    data.schema !== 'sidera.chat-local-command.v1' ||
    typeof data.commandId !== 'string' ||
    !LOCAL_COMMAND_UUID.test(data.commandId) ||
    (data.command !== 'help' && data.command !== 'status')
  ) {
    return null;
  }
  const result = plainObject(data.result);
  if (result === undefined || result.command !== data.command) return null;
  const parsed =
    data.command === 'help' ? parseHelpResult(result) : parseStatusResult(result);
  if (parsed === undefined || parsed.command !== data.command) return null;
  return {
    chatId: record.chatId,
    commandId: data.commandId,
    command: data.command,
    result: parsed
  };
}

export interface ParsedShellCommandRecord {
  readonly chatId: string;
  readonly sequence: number;
  readonly createdAt: string;
  readonly commandId: string;
  readonly command: string;
  readonly directory: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

/** Strict public-record parser; foreign or malformed shell rows are ignored. */
export function parseShellCommandRecord(record: ChatRecord): ParsedShellCommandRecord | null {
  if (
    !exactKeys(record as unknown as Record<string, unknown>, [
      'chatId',
      'sequence',
      'kind',
      'data',
      'createdAt'
    ]) ||
    record.kind !== 'chat.shell_command' ||
    typeof record.chatId !== 'string' ||
    record.chatId === '' ||
    !Number.isSafeInteger(record.sequence) ||
    record.sequence < 1 ||
    typeof record.createdAt !== 'string' ||
    record.createdAt === '' ||
    record.executionId !== undefined ||
    record.runtimeSequence !== undefined
  ) {
    return null;
  }
  const data = plainObject(record.data);
  if (
    data === undefined ||
    !exactKeys(data, [
      'schema',
      'commandId',
      'command',
      'directory',
      'exitCode',
      'signal',
      'timedOut',
      'truncated',
      'stdout',
      'stderr',
      'durationMs'
    ]) ||
    data.schema !== 'sidera.chat-shell-command.v1' ||
    typeof data.commandId !== 'string' ||
    data.commandId === '' ||
    typeof data.command !== 'string' ||
    data.command.trim() === '' ||
    typeof data.directory !== 'string' ||
    (data.exitCode !== null &&
      (typeof data.exitCode !== 'number' || !Number.isSafeInteger(data.exitCode))) ||
    (data.signal !== null && typeof data.signal !== 'string') ||
    typeof data.timedOut !== 'boolean' ||
    typeof data.truncated !== 'boolean' ||
    typeof data.stdout !== 'string' ||
    typeof data.stderr !== 'string' ||
    typeof data.durationMs !== 'number' ||
    !Number.isFinite(data.durationMs) ||
    data.durationMs < 0
  ) {
    return null;
  }
  return {
    chatId: record.chatId,
    sequence: record.sequence,
    createdAt: record.createdAt,
    commandId: data.commandId,
    command: data.command,
    directory: data.directory,
    exitCode: data.exitCode,
    signal: data.signal,
    timedOut: data.timedOut,
    truncated: data.truncated,
    stdout: data.stdout,
    stderr: data.stderr,
    durationMs: data.durationMs
  };
}

/** Returns the shell command after a leading `!`, or null for ordinary text. */
export function parseShellCommandInput(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('!')) return null;
  const command = trimmed.slice(1).trim();
  return command === '' ? null : command;
}

export interface ShellCommandEntry extends ParsedShellCommandRecord {}

export function shellCommandEntries(
  records: readonly ChatRecord[],
  chatId: string
): readonly ShellCommandEntry[] {
  const bySequence = new Map<number, ShellCommandEntry>();
  for (const record of records) {
    if (record.chatId !== chatId) continue;
    const parsed = parseShellCommandRecord(record);
    if (parsed !== null) bySequence.set(parsed.sequence, parsed);
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

export type LocalCommandEntry =
  | {
      readonly sequence: number;
      readonly createdAt: string;
      readonly command: 'help';
      readonly commands: readonly ChatLocalCommandHelpCommand[];
    }
  | {
      readonly sequence: number;
      readonly createdAt: string;
      readonly command: 'status';
      readonly directory: string | null;
      readonly queuePaused: boolean;
      readonly pendingCount: number;
      readonly current: {
        readonly kind: ChatInput['kind'];
        readonly status: ChatInputStatus;
        readonly executionState?: ExecutionState;
      } | null;
      readonly nativeSession: 'recorded' | 'none';
      readonly modelOverride: boolean;
      readonly thinkingOverride: boolean;
    };

/** Stable sequence order and dedupe across POST, SSE, refresh and reload. */
export function localCommandEntries(
  records: readonly ChatRecord[],
  chatId: string
): readonly LocalCommandEntry[] {
  const bySequence = new Map<number, LocalCommandEntry>();
  for (const record of records) {
    if (record.chatId !== chatId) continue;
    const parsed = parseLocalCommandRecord(record);
    if (parsed === null) continue;
    const entry: LocalCommandEntry =
      parsed.result.command === 'help'
        ? {
            sequence: record.sequence,
            createdAt: record.createdAt,
            command: 'help',
            commands: parsed.result.commands
          }
        : {
            sequence: record.sequence,
            createdAt: record.createdAt,
            command: 'status',
            directory: parsed.result.directory,
            queuePaused: parsed.result.queuePaused,
            pendingCount: parsed.result.pendingCount,
            current: parsed.result.current,
            nativeSession: parsed.result.nativeSession,
            modelOverride: parsed.result.modelOverride,
            thinkingOverride: parsed.result.thinkingOverride
          };
    bySequence.set(record.sequence, entry);
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

export interface LocalCommandPlacement {
  /** Local rows immediately before the matching turn's input record. */
  readonly beforeInput: ReadonlyMap<string, readonly LocalCommandEntry[]>;
  /** Rows after the last anchored turn, or the fallback when an anchor is missing. */
  readonly trailing: readonly LocalCommandEntry[];
}

export interface ContextBoundaryEntry {
  readonly sequence: number;
  readonly createdAt: string;
  readonly operationId: string;
  readonly unavailableInputId: string;
  readonly unavailableExecutionId: string;
  readonly roleId: string;
  readonly runtimeId: string;
  readonly directory: string;
  readonly revision: number;
  readonly reasonCode: 'session_resume_not_found';
  readonly queuePaused: true;
  readonly queueResumed: boolean;
  readonly next: 'explicit_input_and_resume';
}

export interface ContextBoundaryEvidenceEntry extends ContextBoundaryEntry {
  readonly fromNativeSessionRef: NativeSessionRef;
}

export interface ContextBoundaryEvidence {
  readonly entries: readonly ContextBoundaryEvidenceEntry[];
  readonly conflicts: readonly string[];
}

export interface ContextBoundaryPlacement {
  readonly beforeInput: ReadonlyMap<string, readonly ContextBoundaryEntry[]>;
  readonly trailing: readonly ContextBoundaryEntry[];
  readonly count: number;
}

const CONTEXT_BOUNDARY_CONFLICT = Symbol('contextBoundaryConflict');

interface ContextBoundaryConflictRecord extends ChatRecord {
  readonly [CONTEXT_BOUNDARY_CONFLICT]: readonly string[];
}

function conflictOperationIds(
  record: ChatRecord | undefined
): readonly string[] | undefined {
  if (record === undefined || record.kind !== 'chat.context_boundary') return undefined;
  const ids = (record as Partial<ContextBoundaryConflictRecord>)[
    CONTEXT_BOUNDARY_CONFLICT
  ];
  return Array.isArray(ids) ? ids : undefined;
}

function makeContextBoundaryConflictRecord(
  base: ChatRecord,
  operationIds: Iterable<string>
): ContextBoundaryConflictRecord {
  return {
    chatId: base.chatId,
    sequence: base.sequence,
    kind: 'chat.context_boundary',
    createdAt: base.createdAt,
    data: {},
    [CONTEXT_BOUNDARY_CONFLICT]: [...new Set(operationIds)].sort()
  };
}

function contextBoundaryEntry(
  record: ChatRecord,
  chatId: string
): ContextBoundaryEvidenceEntry | undefined {
  if (record.chatId !== chatId || record.kind !== 'chat.context_boundary') return undefined;
  if (!Number.isInteger(record.sequence) || record.sequence < 1) return undefined;
  if (conflictOperationIds(record) !== undefined) return undefined;
  const data = plainObject(record.data);
  if (data === undefined) return undefined;
  const operationId = text(data.operationId);
  const unavailableInputId = text(data.unavailableInputId);
  const unavailableExecutionId = text(data.unavailableExecutionId);
  const roleId = text(data.roleId);
  const runtimeId = text(data.runtimeId);
  const directory = text(data.directory);
  const revision = data.revision;
  const reasonCode = text(data.reasonCode);
  const next = text(data.next);
  const fromRef = plainObject(data.fromNativeSessionRef);
  const fromRuntimeId = text(fromRef?.runtimeId);
  const fromSessionId = text(fromRef?.sessionId);
  if (
    operationId === '' ||
    unavailableInputId === '' ||
    unavailableExecutionId === '' ||
    roleId === '' ||
    runtimeId === '' ||
    directory === '' ||
    fromRuntimeId === '' ||
    fromSessionId === '' ||
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    reasonCode !== 'session_resume_not_found' ||
    data.queuePaused !== true ||
    typeof data.queueResumed !== 'boolean' ||
    next !== 'explicit_input_and_resume'
  ) {
    return undefined;
  }
  return {
    sequence: record.sequence,
    createdAt: record.createdAt,
    operationId,
    unavailableInputId,
    unavailableExecutionId,
    roleId,
    runtimeId,
    directory,
    revision,
    reasonCode: 'session_resume_not_found',
    queuePaused: true,
    queueResumed: data.queueResumed,
    next: 'explicit_input_and_resume',
    fromNativeSessionRef: {
      runtimeId: fromRuntimeId,
      sessionId: fromSessionId
    }
  };
}

function boundarySignature(entry: ContextBoundaryEvidenceEntry): string {
  return JSON.stringify({
    operationId: entry.operationId,
    unavailableInputId: entry.unavailableInputId,
    unavailableExecutionId: entry.unavailableExecutionId,
    roleId: entry.roleId,
    runtimeId: entry.runtimeId,
    directory: entry.directory,
    revision: entry.revision,
    reasonCode: entry.reasonCode,
    queuePaused: entry.queuePaused,
    queueResumed: entry.queueResumed,
    next: entry.next,
    fromNativeSessionRef: entry.fromNativeSessionRef
  });
}

function publicBoundaryEntry(entry: ContextBoundaryEvidenceEntry): ContextBoundaryEntry {
  const { fromNativeSessionRef: _fromNativeSessionRef, ...visible } = entry;
  return visible;
}

/**
 * One valid proof per restart operation. Identical duplicate rows collapse to
 * the earliest sequence; conflicting rows for one operation are excluded so no
 * caller can pick a convenient one. A sequence cannot belong to two operations.
 */
export function contextBoundaryEvidence(
  records: readonly ChatRecord[],
  chatId: string
): ContextBoundaryEvidence {
  const byOperation = new Map<string, ContextBoundaryEvidenceEntry[]>();
  const sequenceOwner = new Map<number, string>();
  const conflicts = new Set<string>();
  for (const record of records) {
    if (record.chatId === chatId) {
      const polluted = conflictOperationIds(record);
      if (polluted !== undefined) {
        for (const operationId of polluted) conflicts.add(operationId);
        continue;
      }
    }
    const entry = contextBoundaryEntry(record, chatId);
    if (entry === undefined) continue;
    const owner = sequenceOwner.get(entry.sequence);
    if (owner !== undefined && owner !== entry.operationId) {
      conflicts.add(owner);
      conflicts.add(entry.operationId);
    } else {
      sequenceOwner.set(entry.sequence, entry.operationId);
    }
    const rows = byOperation.get(entry.operationId) ?? [];
    rows.push(entry);
    byOperation.set(entry.operationId, rows);
  }
  const entries: ContextBoundaryEvidenceEntry[] = [];
  for (const [operationId, rows] of byOperation) {
    if (conflicts.has(operationId)) continue;
    const signatures = new Set(rows.map(boundarySignature));
    if (signatures.size !== 1) {
      conflicts.add(operationId);
      continue;
    }
    const first = [...rows].sort((left, right) => left.sequence - right.sequence)[0]!;
    entries.push(first);
  }
  entries.sort((left, right) => left.sequence - right.sequence);
  return {
    entries,
    conflicts: [...conflicts].sort()
  };
}

export function contextBoundaryEntries(
  records: readonly ChatRecord[],
  chatId: string
): readonly ContextBoundaryEntry[] {
  return contextBoundaryEvidence(records, chatId).entries.map(publicBoundaryEntry);
}

export function isValidContextBoundaryRecord(record: ChatRecord): boolean {
  return contextBoundaryEntry(record, record.chatId) !== undefined;
}

export interface CompactedEntry {
  readonly sequence: number;
  readonly operationId: string;
  readonly contextUsage?: ExecutionContextUsage;
  readonly createdAt: string;
}

export interface CompactedPlacement {
  readonly beforeInput: ReadonlyMap<string, readonly CompactedEntry[]>;
  readonly trailing: readonly CompactedEntry[];
  readonly count: number;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readContextUsage(value: unknown): ExecutionContextUsage | undefined {
  const obj = plainObject(value);
  if (obj === undefined) return undefined;
  const rawTokens = readFiniteNumber(obj.contextTokens);
  const rawWindow = readFiniteNumber(obj.contextWindow);
  const contextTokens = rawTokens !== undefined && rawTokens >= 0 ? rawTokens : undefined;
  const contextWindow = rawWindow !== undefined && rawWindow > 0 ? rawWindow : undefined;
  if (contextTokens === undefined && contextWindow === undefined) return undefined;
  return {
    ...(contextTokens === undefined ? {} : { contextTokens }),
    ...(contextWindow === undefined ? {} : { contextWindow })
  };
}

export function compactedEntries(
  records: readonly ChatRecord[],
  chatId: string
): readonly CompactedEntry[] {
  const byOp = new Set<string>();
  const out: CompactedEntry[] = [];
  const ordered = [...records]
    .filter((record) => record.chatId === chatId && record.kind === 'chat.compacted')
    .sort((left, right) => left.sequence - right.sequence);
  for (const record of ordered) {
    const data = recordData(record);
    const operationId = text(data.operationId);
    if (operationId === '' || byOp.has(operationId)) continue;
    byOp.add(operationId);
    const usage = readContextUsage(data.contextUsage);
    out.push({
      sequence: record.sequence,
      operationId,
      ...(usage === undefined ? {} : { contextUsage: usage }),
      createdAt: record.createdAt
    });
  }
  return out;
}

/**
 * Derive latest valid context window fill ratio for the active context generation.
 * Resets after `chat.context_boundary`, and prefers `chat.compacted` telemetry over
 * older usage rows within the same generation.
 */
export function activeContextUsageFromRecords(
  records: readonly ChatRecord[],
  chatId: string
): ActiveContextUsage | null {
  const ordered = [...records]
    .filter((record) => record.chatId === chatId)
    .sort((left, right) => left.sequence - right.sequence);
  let knownWindow: number | undefined;
  let activeUsage: ActiveContextUsage | null = null;
  for (const record of ordered) {
    if (record.kind === 'chat.context_boundary') {
      knownWindow = undefined;
      activeUsage = null;
      continue;
    }
    const data = recordData(record);
    if (record.kind === 'chat.compacted') {
      const cu = readContextUsage(data.contextUsage);
      const nextWindow = cu?.contextWindow ?? knownWindow;
      if (cu?.contextWindow !== undefined) knownWindow = cu.contextWindow;
      if (cu?.contextTokens !== undefined && nextWindow !== undefined && nextWindow > 0) {
        activeUsage = { contextTokens: cu.contextTokens, contextWindow: nextWindow };
      } else {
        activeUsage = null;
      }
      continue;
    }
    if (record.kind === 'usage' || (record.kind === 'status' && data.usage !== undefined)) {
      const direct = readContextUsage(data);
      const nested = readContextUsage(data.usage);
      const nextWindow = direct?.contextWindow ?? nested?.contextWindow ?? knownWindow;
      if (direct?.contextWindow !== undefined || nested?.contextWindow !== undefined) {
        knownWindow = direct?.contextWindow ?? nested?.contextWindow;
      }
      const nextTokens = direct?.contextTokens ?? nested?.contextTokens;
      if (nextTokens !== undefined && nextWindow !== undefined && nextWindow > 0) {
        activeUsage = { contextTokens: nextTokens, contextWindow: nextWindow };
      }
    }
  }
  return activeUsage;
}

function anchorInterstitialEntries<T extends { readonly sequence: number }>(
  turns: readonly { readonly input: ChatInput }[],
  records: readonly ChatRecord[],
  chatId: string,
  entries: readonly T[]
): {
  readonly beforeInput: ReadonlyMap<string, readonly T[]>;
  readonly trailing: readonly T[];
} {
  const anchors = new Map<string, number>();
  for (const record of records) {
    if (record.chatId !== chatId || record.kind !== 'input.submitted') continue;
    const inputId = text(plainObject(record.data)?.inputId);
    if (inputId === '') continue;
    const current = anchors.get(inputId);
    if (current === undefined || record.sequence < current) {
      anchors.set(inputId, record.sequence);
    }
  }
  if (!turns.every((turn) => anchors.has(turn.input.inputId))) {
    return { beforeInput: new Map(), trailing: entries };
  }
  const beforeInput = new Map<string, T[]>();
  let cursor = 0;
  for (const turn of turns) {
    const anchor = anchors.get(turn.input.inputId)!;
    const rows: T[] = [];
    while (cursor < entries.length && entries[cursor]!.sequence < anchor) {
      rows.push(entries[cursor]!);
      cursor += 1;
    }
    if (rows.length > 0) beforeInput.set(turn.input.inputId, rows);
  }
  return {
    beforeInput,
    trailing: entries.slice(cursor)
  };
}

/**
 * Place only valid boundary rows against authoritative input.submitted
 * anchors. Missing anchors use a deterministic trailing fallback; turns are
 * never sorted or rewritten.
 */
export function placeContextBoundaries(
  turns: readonly { readonly input: ChatInput }[],
  records: readonly ChatRecord[],
  chatId: string
): ContextBoundaryPlacement {
  const entries = contextBoundaryEntries(records, chatId);
  const placed = anchorInterstitialEntries(turns, records, chatId, entries);
  return { ...placed, count: entries.length };
}

export function placeCompactedEntries(
  turns: readonly { readonly input: ChatInput }[],
  records: readonly ChatRecord[],
  chatId: string
): CompactedPlacement {
  const entries = compactedEntries(records, chatId);
  const placed = anchorInterstitialEntries(turns, records, chatId, entries);
  return { ...placed, count: entries.length };
}

/**
 * Keep the existing turn order and place local rows only against authoritative
 * `input.submitted` sequences. Missing anchors use a deterministic trailing
 * fallback rather than inventing a record position or sorting turns.
 */
export function placeLocalCommands(
  turns: readonly ChatTurn[],
  records: readonly ChatRecord[],
  chatId: string
): LocalCommandPlacement {
  const localCommands = localCommandEntries(records, chatId);
  return anchorInterstitialEntries(turns, records, chatId, localCommands);
}

export interface ShellCommandPlacement {
  readonly beforeInput: ReadonlyMap<string, readonly ShellCommandEntry[]>;
  readonly trailing: readonly ShellCommandEntry[];
}

export function placeShellCommands(
  turns: readonly ChatTurn[],
  records: readonly ChatRecord[],
  chatId: string
): ShellCommandPlacement {
  return anchorInterstitialEntries(turns, records, chatId, shellCommandEntries(records, chatId));
}

export interface DirectoryChangedEntry {
  readonly sequence: number;
  readonly createdAt: string;
  readonly fromDirectory: string | null;
  readonly toDirectory: string;
  readonly handoffArmed: boolean;
}

export function directoryChangedEntries(
  records: readonly ChatRecord[],
  chatId: string
): readonly DirectoryChangedEntry[] {
  const bySequence = new Map<number, DirectoryChangedEntry>();
  for (const record of records) {
    if (
      record.chatId !== chatId ||
      record.kind !== 'directory.changed' ||
      record.executionId !== undefined ||
      record.runtimeSequence !== undefined
    ) {
      continue;
    }
    const data = recordData(record);
    if (data.source !== 'ui_direct' || data.inputId !== undefined) continue;
    const toDirectory = text(data.toDirectory);
    if (toDirectory === '') continue;
    const fromDirectory =
      typeof data.fromDirectory === 'string' && data.fromDirectory !== ''
        ? data.fromDirectory
        : null;
    bySequence.set(record.sequence, {
      sequence: record.sequence,
      createdAt: record.createdAt,
      fromDirectory,
      toDirectory,
      handoffArmed: data.handoffArmed === true
    });
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

export interface DirectoryChangedPlacement {
  readonly beforeInput: ReadonlyMap<string, readonly DirectoryChangedEntry[]>;
  readonly trailing: readonly DirectoryChangedEntry[];
}

export function placeDirectoryChanged(
  turns: readonly ChatTurn[],
  records: readonly ChatRecord[],
  chatId: string
): DirectoryChangedPlacement {
  return anchorInterstitialEntries(
    turns,
    records,
    chatId,
    directoryChangedEntries(records, chatId)
  );
}

function byRuntimeOrder(left: ChatRecord, right: ChatRecord): number {
  const leftSequence = left.runtimeSequence ?? left.sequence;
  const rightSequence = right.runtimeSequence ?? right.sequence;
  return leftSequence - rightSequence;
}

function approvalPrompt(record: ChatRecord): ApprovalPrompt | null {
  const data = recordData(record);
  const requestId = text(data.requestId);
  if (requestId.trim() === '') return null;
  const rawStatus = text(data.status);
  const status: ApprovalRecordStatus =
    rawStatus === 'pending' || rawStatus === 'replied' || rawStatus === 'rejected'
      ? rawStatus
      : 'unknown';
  const action =
    data.action === undefined
      ? null
      : typeof data.action === 'string'
        ? text(data.action)
        : undefined;
  const resources =
    data.resources === undefined
      ? []
      : Array.isArray(data.resources) &&
          data.resources.every((item) => typeof item === 'string')
        ? data.resources
        : undefined;
  const message =
    data.message === undefined
      ? null
      : typeof data.message === 'string'
        ? text(data.message)
        : undefined;
  if (action === undefined || resources === undefined || message === undefined) return null;
  return { requestId, status, action, resources, message };
}

export function approvalRecordFor(
  records: readonly ChatRecord[],
  executionId: string,
  requestId: string
): ApprovalPrompt | null {
  const record = records
    .filter(
      (candidate) =>
        candidate.executionId === executionId &&
        candidate.kind === 'approval' &&
        text(recordData(candidate).requestId) === requestId
    )
    .sort(byRuntimeOrder)
    .at(-1);
  return record === undefined ? null : approvalPrompt(record);
}

export function approvalStatusFor(
  records: readonly ChatRecord[],
  executionId: string,
  requestId: string
): ApprovalRecordStatus | null {
  const record = records
    .filter(
      (candidate) =>
        candidate.executionId === executionId &&
        candidate.kind === 'approval' &&
        text(recordData(candidate).requestId) === requestId
    )
    .sort(byRuntimeOrder)
    .at(-1);
  if (record === undefined) return null;
  const raw = text(recordData(record).status);
  return raw === 'pending' || raw === 'replied' || raw === 'rejected' ? raw : 'unknown';
}

function buildAssistant(input: ChatInput, records: readonly ChatRecord[]): AssistantTurn | null {
  if (!input.executionId) return null;
  const executionRecords = records
    .filter(
      (record) =>
        record.chatId === input.chatId && record.executionId === input.executionId
    )
    .sort(byRuntimeOrder);

  const replySegments: string[] = [];
  const replyById = new Map<string, string>();
  for (const record of executionRecords) {
    if (record.kind !== 'reply.delta') continue;
    const messageId = text(recordData(record).assistantMessageId) || '__reply__';
    if (!replyById.has(messageId)) replySegments.push(messageId);
    replyById.set(messageId, (replyById.get(messageId) ?? '') + text(recordData(record).delta));
  }
  const reasoning = executionRecords
    .filter((record) => record.kind === 'reasoning.delta')
    .map((record) => text(recordData(record).delta))
    .join('');

  const finalStatus = [...executionRecords]
    .reverse()
    .find(
      (record) =>
        record.kind === 'status' &&
        (typeof recordData(record).finalText === 'string' ||
          recordData(record).gap === 'stream_gap')
    );
  const finalText = finalStatus ? text(recordData(finalStatus).finalText) : '';
  const fromStreamGap =
    finalStatus !== undefined &&
    recordData(finalStatus).gap === 'stream_gap' &&
    finalText !== '';
  if (fromStreamGap) {
    const finalMessageId = finalStatus ? text(recordData(finalStatus).assistantMessageId) : '';
    if (finalMessageId !== '') {
      if (!replyById.has(finalMessageId)) {
        if (replySegments.length === 1 && replySegments[0] === '__reply__') {
          replyById.set('__reply__', finalText);
        } else {
          replySegments.push(finalMessageId);
          replyById.set(finalMessageId, finalText);
        }
      } else {
        replyById.set(finalMessageId, finalText);
      }
    } else if (replySegments.length > 1) {
      replyById.set(replySegments[replySegments.length - 1]!, finalText);
    } else {
      const key = replySegments[0] ?? '__reply_gap__';
      if (replySegments.length === 0) replySegments.push(key);
      replyById.set(key, finalText);
    }
  }
  const reply = replySegments.map((key) => replyById.get(key) ?? '').join('');

  const trace = buildExecutionTrace(executionRecords, input.executionId, undefined, input.chatId);
  const tools: readonly ToolActivity[] = trace.tools.map((tool) => ({
    id: tool.toolCallId ?? tool.key,
    name: tool.name,
    status:
      tool.status === 'completed'
        ? 'ok'
        : tool.status === 'failed'
          ? 'failed'
          : tool.status === 'in_progress' || tool.status === 'pending'
            ? 'running'
            : tool.status,
    ok: tool.ok
  }));

  const latestApproval = [...executionRecords]
    .reverse()
    .find((record) => record.kind === 'approval');
  const approvalRecord = latestApproval ? approvalPrompt(latestApproval) : null;
  const approval = approvalRecord?.status === 'pending' ? approvalRecord : null;

  const terminal = [...executionRecords]
    .reverse()
    .find((record) => record.kind === 'terminal');
  const terminalOutcome = terminal
    ? nonEmptyText(recordData(terminal).outcome) ??
      nonEmptyText(recordData(terminal).state) ??
      null
    : null;

  const isRunning =
    terminalOutcome === null &&
    ['accepted', 'preparing', 'waiting', 'running'].includes(input.status);
  const turnChangesSummary =
    terminalOutcome !== null ? extractTurnChangesSummary(executionRecords) : null;

  return {
    executionId: input.executionId,
    text: reply || finalText,
    fromStreamGap,
    reasoning,
    tools: [...tools.values()],
    approval,
    approvalRecord,
    terminalOutcome,
    trace,
    isRunning,
    turnChangesSummary
  };
}

export function buildChatTimeline(
  inputs: readonly ChatInput[],
  records: readonly ChatRecord[]
): ChatTimeline {
  const turns = [...inputs]
    .filter((input) => input.status !== 'withdrawn')
    .sort((left, right) => left.queueOrder - right.queueOrder)
    .map((input) => ({ input, assistant: buildAssistant(input, records) }));

  const pauseState = [...records]
    .reverse()
    .find((record) => record.kind === 'queue.paused' || record.kind === 'queue.resumed');
  const pausedReason =
    pauseState?.kind === 'queue.paused'
      ? text(recordData(pauseState).reasonCode) || 'paused'
      : null;
  const hasUnknown = inputs.some((input) => input.status === 'unknown');

  return { turns, pausedReason, hasUnknown };
}

export interface RoleSwitchRecordMatch {
  readonly record: ChatRecord;
  readonly chatId: string;
  readonly operationId: string;
  readonly fromRoleId: string;
  readonly toRoleId: string;
  readonly fromRevision: number;
  readonly revision: number;
}

export type RuntimeHandoffReason =
  | 'runtime_switched'
  | 'role_switched'
  | 'native_session_lost'
  | string;

export interface RuntimeHandoffInfo {
  readonly record: ChatRecord;
  readonly sequence: number;
  readonly createdAt: string;
  readonly reason: RuntimeHandoffReason;
  readonly fromRuntimeId?: string;
  readonly toRuntimeId?: string;
  readonly handoffId?: string;
  readonly inputId?: string;
  readonly coveredThroughInputId?: string;
}

export function isSessionLostHandoffReason(reason: string): boolean {
  return reason === 'session_lost' || reason === 'native_session_lost';
}

/**
 * Parse the backend's `chat.runtime_handoff` marker. These records are only a
 * quiet divider in the conversation; unknown reason codes are still rendered
 * without guessing a runtime name.
 */
export function parseRuntimeHandoff(record: ChatRecord): RuntimeHandoffInfo | undefined {
  if (record.kind !== 'chat.runtime_handoff') return undefined;
  const data = recordData(record);
  const reason =
    typeof data.reason === 'string' && data.reason !== '' ? data.reason : 'runtime_switched';
  return {
    record,
    sequence: record.sequence,
    createdAt: record.createdAt,
    reason,
    ...(typeof data.fromRuntimeId === 'string' ? { fromRuntimeId: data.fromRuntimeId } : {}),
    ...(typeof data.toRuntimeId === 'string' ? { toRuntimeId: data.toRuntimeId } : {}),
    ...(typeof data.handoffId === 'string' ? { handoffId: data.handoffId } : {}),
    ...(typeof data.inputId === 'string' ? { inputId: data.inputId } : {}),
    ...(typeof data.coveredThroughInputId === 'string'
      ? { coveredThroughInputId: data.coveredThroughInputId }
      : {})
  };
}

export function collectRuntimeHandoffs(
  records: readonly ChatRecord[],
  chatId: string
): readonly RuntimeHandoffInfo[] {
  const result: RuntimeHandoffInfo[] = [];
  for (const record of records) {
    if (record.chatId !== chatId) continue;
    const parsed = parseRuntimeHandoff(record);
    if (parsed !== undefined) result.push(parsed);
  }
  return result.sort((left, right) => left.sequence - right.sequence);
}

export interface RuntimeHandoffPlacement {
  readonly beforeInput: ReadonlyMap<string, readonly RuntimeHandoffInfo[]>;
  readonly trailing: readonly RuntimeHandoffInfo[];
  readonly count: number;
}

export function placeRuntimeHandoffs(
  turns: readonly { readonly input: ChatInput }[],
  records: readonly ChatRecord[],
  chatId: string
): RuntimeHandoffPlacement {
  const entries = collectRuntimeHandoffs(records, chatId);
  const indexByInputId = new Map<string, number>();
  turns.forEach((turn, index) => {
    if (!indexByInputId.has(turn.input.inputId)) {
      indexByInputId.set(turn.input.inputId, index);
    }
  });
  const beforeInput = new Map<string, RuntimeHandoffInfo[]>();
  const trailing: RuntimeHandoffInfo[] = [];
  const fallback: RuntimeHandoffInfo[] = [];
  for (const entry of entries) {
    const directIndex =
      entry.inputId === undefined ? undefined : indexByInputId.get(entry.inputId);
    if (directIndex !== undefined) {
      const target = turns[directIndex]!.input.inputId;
      const rows = beforeInput.get(target) ?? [];
      rows.push(entry);
      beforeInput.set(target, rows);
      continue;
    }
    const coveredIndex =
      entry.coveredThroughInputId === undefined
        ? undefined
        : indexByInputId.get(entry.coveredThroughInputId);
    if (coveredIndex !== undefined) {
      const next = turns[coveredIndex + 1];
      if (next === undefined) {
        trailing.push(entry);
      } else {
        const rows = beforeInput.get(next.input.inputId) ?? [];
        rows.push(entry);
        beforeInput.set(next.input.inputId, rows);
      }
      continue;
    }
    fallback.push(entry);
  }
  if (fallback.length > 0) {
    const placed = anchorInterstitialEntries(turns, records, chatId, fallback);
    for (const [inputId, rows] of placed.beforeInput) {
      const existing = beforeInput.get(inputId) ?? [];
      beforeInput.set(
        inputId,
        [...existing, ...rows].sort((left, right) => left.sequence - right.sequence)
      );
    }
    trailing.push(...placed.trailing);
  }
  for (const [inputId, rows] of beforeInput) {
    rows.sort((left, right) => left.sequence - right.sequence);
    beforeInput.set(inputId, rows);
  }
  trailing.sort((left, right) => left.sequence - right.sequence);
  return { beforeInput, trailing, count: entries.length };
}

/**
 * Exact `chat.role_switched` projection for read-only reconciliation. A target
 * roleId match alone is never accepted: the operation id, chat, both role ids
 * and both revisions must all match.
 */
export function findRoleSwitchRecord(
  records: readonly ChatRecord[],
  input: {
    readonly chatId: string;
    readonly operationId: string;
    readonly fromRoleId: string;
    readonly toRoleId: string;
    readonly runtimeId?: string;
    readonly expectedRevision: number;
  }
): RoleSwitchRecordMatch | undefined {
  for (const record of records) {
    if (record.kind !== 'chat.role_switched' || record.chatId !== input.chatId) continue;
    const data = recordData(record);
    if (
      data.operationId !== input.operationId ||
      data.fromRoleId !== input.fromRoleId ||
      data.toRoleId !== input.toRoleId ||
      (input.runtimeId !== undefined && data.runtimeId !== input.runtimeId) ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1 ||
      data.fromRevision !== input.expectedRevision ||
      data.revision !== input.expectedRevision + 1 ||
      !Number.isSafeInteger(data.fromRevision) ||
      !Number.isSafeInteger(data.revision)
    ) {
      continue;
    }
    return {
      record,
      chatId: record.chatId,
      operationId: data.operationId as string,
      fromRoleId: data.fromRoleId as string,
      toRoleId: data.toRoleId as string,
      fromRevision: data.fromRevision as number,
      revision: data.revision as number
    };
  }
  return undefined;
}

export function mergeInputs(
  existing: readonly ChatInput[],
  incoming: readonly ChatInput[]
): readonly ChatInput[] {
  const byId = new Map<string, ChatInput>();
  for (const row of [...existing, ...incoming]) {
    const current = byId.get(row.inputId);
    if (current === undefined || row.revision >= current.revision) byId.set(row.inputId, row);
  }
  return [...byId.values()].sort((left, right) => left.queueOrder - right.queueOrder);
}

export function mergeRecords(
  existing: readonly ChatRecord[],
  incoming: readonly ChatRecord[]
): readonly ChatRecord[] {
  const bySequence = new Map<number, ChatRecord>();
  for (const record of [...existing, ...incoming]) {
    if (!Number.isInteger(record.sequence) || record.sequence < 1) continue;
    const current = bySequence.get(record.sequence);
    const currentConflict = conflictOperationIds(current);
    const incomingConflict = conflictOperationIds(record);
    const currentBoundary =
      current?.kind === 'chat.context_boundary'
        ? contextBoundaryEntry(current, current.chatId)
        : undefined;
    const incomingBoundary =
      record.kind === 'chat.context_boundary'
        ? contextBoundaryEntry(record, record.chatId)
        : undefined;
    // Internal conflict markers are module-private and sticky: external JSON
    // cannot forge them, and every valid boundary colliding on the sequence
    // adds its operationId so another sequence cannot settle that operation.
    if (currentConflict !== undefined || incomingConflict !== undefined) {
      const base = currentConflict !== undefined ? current! : record;
      const nextIds = new Set<string>([
        ...(currentConflict ?? []),
        ...(incomingConflict ?? [])
      ]);
      if (currentBoundary !== undefined && current!.chatId === base.chatId) {
        nextIds.add(currentBoundary.operationId);
      }
      if (incomingBoundary !== undefined && record.chatId === base.chatId) {
        nextIds.add(incomingBoundary.operationId);
      }
      if (
        currentConflict !== undefined &&
        nextIds.size === currentConflict.length &&
        currentConflict.every((id) => nextIds.has(id))
      ) {
        continue;
      }
      if (
        currentConflict === undefined &&
        incomingConflict !== undefined &&
        nextIds.size === incomingConflict.length &&
        incomingConflict.every((id) => nextIds.has(id))
      ) {
        bySequence.set(record.sequence, record);
        continue;
      }
      bySequence.set(record.sequence, makeContextBoundaryConflictRecord(base, nextIds));
      continue;
    }
    if (
      currentBoundary !== undefined &&
      incomingBoundary !== undefined &&
      current!.chatId === record.chatId &&
      boundarySignature(currentBoundary) !== boundarySignature(incomingBoundary)
    ) {
      bySequence.set(
        record.sequence,
        makeContextBoundaryConflictRecord(current!, [
          currentBoundary.operationId,
          incomingBoundary.operationId
        ])
      );
      continue;
    }
    // A valid boundary already observed must not be replaced by a later stale
    // or malformed page for the same sequence. The reverse repairs a slot that
    // only held an unreadable boundary.
    if (currentBoundary !== undefined) continue;
    bySequence.set(record.sequence, record);
  }
  return [...bySequence.values()].sort((left, right) => left.sequence - right.sequence);
}

export interface SseFrame {
  readonly id: number | null;
  readonly data: ChatRecord | null;
}

export function parseSseFrames(text: string): { readonly frames: readonly SseFrame[]; readonly rest: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const frames: SseFrame[] = [];
  for (const block of blocks) {
    if (block.trim() === '') continue;
    let id: number | null = null;
    let data: ChatRecord | null = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('id: ')) {
        const candidate = Number(line.slice(4));
        if (Number.isInteger(candidate)) id = candidate;
      } else if (line.startsWith('data: ')) {
        try {
          const parsed = JSON.parse(line.slice(6)) as ChatRecord;
          if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.sequence)) {
            data = parsed;
          }
        } catch {
          data = null;
        }
      }
    }
    if (id !== null || data !== null) frames.push({ id, data });
  }
  return { frames, rest };
}

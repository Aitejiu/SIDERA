import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HostUsageRecord,
  HostUsageScanOptions,
  HostUsageScannerPort
} from './usage-ports.js';

const MAX_FILES = 1200;
const MAX_CANDIDATES = 4000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const RECURSION_DEPTH = 10;

const KNOWN_RUNTIME_IDS = new Set([
  'claude',
  'codex',
  'antigravity',
  'opencode',
  'pi',
  'dsh',
  'muse',
  'kimi',
  'grok',
  'qwen',
  'factory',
  'qoder',
  'codebuddy',
  'devin',
  'bottega'
]);

interface TokenValues {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface RollingContext {
  sessionId?: string;
  model?: string;
  prevTotalSig?: string;
  prevTotals?: TokenValues;
}

interface FileCandidate {
  readonly filePath: string;
  readonly mtimeMs: number;
}

function isInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return 0;
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function normalizeTimestamp(raw: unknown, fallbackMs: number): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 10_000_000_000 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function runtimeFromPath(filePath: string): string | null {
  const normalized = path
    .resolve(filePath)
    .split(path.sep)
    .join('/')
    .toLowerCase();
  if (normalized.includes('/.claude/')) return 'claude';
  if (normalized.includes('/.codex/')) return 'codex';
  if (normalized.includes('/.gemini/')) return 'antigravity';
  if (normalized.includes('opencode')) return 'opencode';
  if (normalized.includes('/.pi/')) return 'pi';
  if (normalized.includes('/.dsh/')) return 'dsh';
  if (normalized.includes('muse')) return 'muse';
  return null;
}

function normalizeExplicitRuntime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return KNOWN_RUNTIME_IDS.has(normalized) ? normalized : null;
}

function resolveRuntimeId(
  filePath: string,
  record: Record<string, unknown>,
  payloadRecord: Record<string, unknown> | null
): string {
  const pathRuntime = runtimeFromPath(filePath);
  if (pathRuntime) return pathRuntime;
  const messageRecord = asObject(record.message);
  for (const candidate of [
    record.runtimeId,
    record.runtime,
    payloadRecord?.runtimeId,
    payloadRecord?.runtime,
    messageRecord?.runtimeId,
    messageRecord?.runtime
  ]) {
    const normalized = normalizeExplicitRuntime(candidate);
    if (normalized) return normalized;
  }
  return 'local';
}

function defaultSessionIdForFile(filePath: string): string {
  const normalized = path
    .resolve(filePath)
    .split(path.sep)
    .join('/');
  const brainMatch = /\/\.gemini\/antigravity-cli\/brain\/([^/]+)(?:\/|$)/i.exec(normalized);
  if (brainMatch?.[1]) {
    try {
      return decodeURIComponent(brainMatch[1]);
    } catch {
      return brainMatch[1];
    }
  }
  return `local:${path.basename(filePath).replace(/\.[^.]+$/, '')}`;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readTokenValues(source: Record<string, unknown>): TokenValues {
  return {
    input: numberField(source, [
      'input_tokens',
      'inputTokens',
      'prompt_tokens',
      'promptTokens'
    ]),
    output: numberField(source, [
      'output_tokens',
      'outputTokens',
      'completion_tokens',
      'completionTokens'
    ]),
    cacheRead: numberField(source, [
      'cache_read_input_tokens',
      'cacheReadTokens',
      'cache_read_tokens',
      'cacheRead',
      'cached_input_tokens',
      'cachedInputTokens'
    ]),
    cacheWrite: numberField(source, [
      'cache_creation_input_tokens',
      'cacheWriteTokens',
      'cache_write_tokens',
      'cacheWrite',
      'cache_creation_tokens'
    ])
  };
}

function hasTokens(values: TokenValues): boolean {
  return (
    values.input > 0 ||
    values.output > 0 ||
    values.cacheRead > 0 ||
    values.cacheWrite > 0
  );
}

function pickUsageSource(record: Record<string, unknown>): Record<string, unknown> | null {
  const message = asObject(record.message);
  const response = asObject(record.response);
  const payload = asObject(record.payload);
  const payloadInfo = payload ? asObject(payload.info) : null;
  const info = asObject(record.info);
  const candidates: Array<Record<string, unknown> | null> = [
    asObject(record.usage),
    asObject(record.usage_metadata),
    asObject(record.token_usage),
    asObject(record.last_token_usage),
    message ? asObject(message.usage) : null,
    response ? asObject(response.usage) : null,
    response ? asObject(response.usage_metadata) : null,
    payload ? asObject(payload.usage) : null,
    payload ? asObject(payload.last_token_usage) : null,
    payloadInfo ? asObject(payloadInfo.usage) : null,
    payloadInfo ? asObject(payloadInfo.last_token_usage) : null,
    payloadInfo ? asObject(payloadInfo.total_token_usage) : null,
    info ? asObject(info.usage) : null,
    info ? asObject(info.last_token_usage) : null,
    info ? asObject(info.total_token_usage) : null,
    asObject(record.total_token_usage)
  ];
  for (const candidate of candidates) {
    if (candidate) return candidate;
  }
  return record;
}

function extractModel(record: Record<string, unknown>): string | undefined {
  const messageRecord = asObject(record.message);
  const responseRecord = asObject(record.response);
  const payloadRecord = asObject(record.payload);
  const payloadInfo = payloadRecord ? asObject(payloadRecord.info) : null;
  const infoRecord = asObject(record.info);
  const candidates = [
    record.model,
    record.modelId,
    record.model_name,
    messageRecord?.model,
    messageRecord?.modelId,
    responseRecord?.model,
    responseRecord?.modelId,
    payloadRecord?.model,
    payloadRecord?.modelId,
    payloadInfo?.model,
    payloadInfo?.modelId,
    infoRecord?.model,
    infoRecord?.modelId
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0 && trimmed.toLowerCase() !== 'unknown') return trimmed;
    }
  }
  return undefined;
}

function extractSessionFromRecord(record: Record<string, unknown>): string | undefined {
  const recordType = typeof record.type === 'string' ? record.type.toLowerCase() : '';
  const messageRecord = asObject(record.message);
  const payloadRecord = asObject(record.payload);
  const payloadType =
    typeof payloadRecord?.type === 'string' ? payloadRecord.type.toLowerCase() : '';
  const explicit =
    stringField(record, ['sessionId', 'session_id', 'conversationId', 'conversation_id']) ??
    (payloadRecord
      ? stringField(payloadRecord, [
          'sessionId',
          'session_id',
          'conversationId',
          'conversation_id'
        ])
      : undefined) ??
    (messageRecord
      ? stringField(messageRecord, [
          'sessionId',
          'session_id',
          'conversationId',
          'conversation_id'
        ])
      : undefined);
  if (explicit) return explicit;
  if (
    payloadRecord &&
    typeof payloadRecord.id === 'string' &&
    payloadRecord.id.trim().length > 0 &&
    !recordType.includes('token_count') &&
    !payloadType.includes('token_count')
  ) {
    return payloadRecord.id.trim();
  }
  return undefined;
}

function updateRollingContext(record: Record<string, unknown>, rolling: RollingContext): void {
  const model = extractModel(record);
  if (model) rolling.model = model;
  const sessionId = extractSessionFromRecord(record);
  if (sessionId) rolling.sessionId = sessionId;
}

function detectTotalSnapshot(
  record: Record<string, unknown>
): { readonly totalSource: Record<string, unknown>; readonly lastSource: Record<string, unknown> | null } | null {
  const payloadRecord = asObject(record.payload);
  const infoRecord = asObject(record.info);
  const payloadInfo = payloadRecord ? asObject(payloadRecord.info) : null;
  const totalObject =
    asObject(record.total_token_usage) ??
    (infoRecord ? asObject(infoRecord.total_token_usage) : null) ??
    (payloadRecord ? asObject(payloadRecord.total_token_usage) : null) ??
    (payloadInfo ? asObject(payloadInfo.total_token_usage) : null);
  if (!totalObject) return null;
  const lastObject =
    asObject(record.last_token_usage) ??
    (infoRecord ? asObject(infoRecord.last_token_usage) : null) ??
    (payloadRecord ? asObject(payloadRecord.last_token_usage) : null) ??
    (payloadInfo ? asObject(payloadInfo.last_token_usage) : null);
  return { totalSource: totalObject, lastSource: lastObject };
}

function tokenSignature(values: TokenValues): string {
  return `${values.input}:${values.output}:${values.cacheRead}:${values.cacheWrite}`;
}

function buildTokenRecord(params: {
  readonly filePath: string;
  readonly index: number;
  readonly defaultSessionId: string;
  readonly fallbackTimestamp: number;
  readonly record: Record<string, unknown>;
  readonly values: TokenValues;
  readonly rolling: RollingContext;
}): HostUsageRecord {
  const { record, filePath, index, defaultSessionId, fallbackTimestamp, values, rolling } = params;
  const messageRecord = asObject(record.message) ?? record;
  const responseRecord = asObject(record.response);
  const payloadRecord = asObject(record.payload);
  const model = extractModel(record) ?? rolling.model ?? 'unknown';
  const sessionId =
    stringField(record, ['sessionId', 'session_id', 'conversationId', 'conversation_id']) ??
    (payloadRecord
      ? stringField(payloadRecord, [
          'sessionId',
          'session_id',
          'conversationId',
          'conversation_id'
        ])
      : undefined) ??
    rolling.sessionId ??
    defaultSessionId;
  return {
    sessionId,
    requestId:
      stringField(record, ['requestId', 'request_id', 'uuid']) ??
      (payloadRecord
        ? stringField(payloadRecord, ['requestId', 'request_id', 'uuid'])
        : undefined) ??
      `${path.basename(filePath)}-${index}`,
    runtimeId: resolveRuntimeId(filePath, record, payloadRecord),
    model,
    roleId:
      stringField(record, ['roleId', 'profileId', 'role_id']) ??
      (payloadRecord ? stringField(payloadRecord, ['roleId', 'profileId', 'role_id']) : undefined),
    roleName:
      stringField(record, ['roleName', 'role', 'profileName']) ??
      (payloadRecord ? stringField(payloadRecord, ['roleName', 'role', 'profileName']) : undefined),
    timestamp: normalizeTimestamp(
      record.timestamp ??
        record.createdAt ??
        record.created_at ??
        record.time ??
        payloadRecord?.timestamp ??
        payloadRecord?.createdAt ??
        messageRecord.timestamp ??
        messageRecord.createdAt ??
        responseRecord?.timestamp,
      fallbackTimestamp
    ),
    inputTokens: values.input,
    outputTokens: values.output,
    cacheReadTokens: values.cacheRead,
    cacheWriteTokens: values.cacheWrite,
    outcome:
      stringField(record, ['outcome', 'status']) ??
      (messageRecord !== record ? stringField(messageRecord, ['outcome', 'status']) : undefined) ??
      (payloadRecord ? stringField(payloadRecord, ['outcome', 'status']) : undefined) ??
      'completed',
    logPath: filePath
  };
}

function extractRecords(
  value: unknown,
  context: {
    readonly filePath: string;
    readonly fallbackTimestamp: number;
    readonly index: number;
    readonly defaultSessionId: string;
    readonly rolling?: RollingContext;
  }
): HostUsageRecord[] {
  const results: HostUsageRecord[] = [];
  if (Array.isArray(value)) {
    for (const item of value) results.push(...extractRecords(item, context));
    return results;
  }
  if (typeof value !== 'object' || value === null) return results;
  const record = value as Record<string, unknown>;
  const usageSource = pickUsageSource(record) ?? record;
  const values = readTokenValues(usageSource);
  let hadUsage = false;
  if (hasTokens(values)) {
    hadUsage = true;
    const messageRecord = asObject(record.message) ?? record;
    const responseRecord = asObject(record.response);
    const payloadRecord = asObject(record.payload);
    const model = extractModel(record) ?? context.rolling?.model ?? 'unknown';
    const sessionId =
      extractSessionFromRecord(record) ??
      context.rolling?.sessionId ??
      context.defaultSessionId;
    results.push({
      sessionId,
      requestId:
        stringField(record, ['requestId', 'request_id', 'id', 'uuid']) ??
        (payloadRecord
          ? stringField(payloadRecord, ['requestId', 'request_id', 'id', 'uuid'])
          : undefined) ??
        stringField(messageRecord, ['requestId', 'request_id', 'id']) ??
        `${path.basename(context.filePath)}-${context.index}`,
      runtimeId: resolveRuntimeId(context.filePath, record, payloadRecord),
      model,
      roleId:
        stringField(record, ['roleId', 'profileId', 'role_id']) ??
        (payloadRecord
          ? stringField(payloadRecord, ['roleId', 'profileId', 'role_id'])
          : undefined),
      roleName:
        stringField(record, ['roleName', 'role', 'profileName']) ??
        (payloadRecord
          ? stringField(payloadRecord, ['roleName', 'role', 'profileName'])
          : undefined),
      timestamp: normalizeTimestamp(
        record.timestamp ??
          record.createdAt ??
          record.created_at ??
          record.time ??
          messageRecord.timestamp ??
          messageRecord.createdAt ??
          responseRecord?.timestamp ??
          payloadRecord?.timestamp ??
          payloadRecord?.createdAt,
        context.fallbackTimestamp
      ),
      inputTokens: values.input,
      outputTokens: values.output,
      cacheReadTokens: values.cacheRead,
      cacheWriteTokens: values.cacheWrite,
      outcome:
        stringField(record, ['outcome', 'status']) ??
        (messageRecord !== record
          ? stringField(messageRecord, ['outcome', 'status'])
          : undefined) ??
        (payloadRecord ? stringField(payloadRecord, ['outcome', 'status']) : undefined) ??
        'completed',
      logPath: context.filePath
    });
  }
  for (const key of [
    'messages',
    'events',
    'entries',
    'turns',
    'records',
    'items',
    'requests',
    'sessions',
    'data',
    'usageEvents',
    'tokenEvents',
    'payload'
  ]) {
    const nested = record[key];
    if (Array.isArray(nested)) results.push(...extractRecords(nested, context));
  }
  if (!hadUsage) {
    for (const key of ['payload', 'data', 'message', 'response']) {
      const nested = asObject(record[key]);
      if (nested && !Array.isArray(nested)) {
        results.push(...extractRecords(nested, context));
      }
    }
  }
  return results;
}

function parseJsonlText(
  text: string,
  filePath: string,
  fallbackTimestamp: number,
  defaultSessionId: string
): HostUsageRecord[] {
  const results: HostUsageRecord[] = [];
  const rolling: RollingContext = {};
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    const records = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of records) {
      const record = asObject(item);
      if (!record) continue;
      updateRollingContext(record, rolling);
      const snapshot = detectTotalSnapshot(record);
      if (snapshot) {
        const totalValues = readTokenValues(snapshot.totalSource);
        const totalSig = tokenSignature(totalValues);
        if (rolling.prevTotalSig === totalSig) continue;
        const lastValues = snapshot.lastSource
          ? readTokenValues(snapshot.lastSource)
          : null;
        const previous = rolling.prevTotals;
        const values: TokenValues = lastValues
          ? lastValues
          : previous
            ? {
                input: Math.max(0, totalValues.input - previous.input),
                output: Math.max(0, totalValues.output - previous.output),
                cacheRead: Math.max(0, totalValues.cacheRead - previous.cacheRead),
                cacheWrite: Math.max(0, totalValues.cacheWrite - previous.cacheWrite)
              }
            : totalValues;
        rolling.prevTotalSig = totalSig;
        rolling.prevTotals = totalValues;
        if (!hasTokens(values)) continue;
        results.push(
          buildTokenRecord({
            filePath,
            index,
            defaultSessionId,
            fallbackTimestamp,
            record,
            values,
            rolling
          })
        );
        continue;
      }
      results.push(
        ...extractRecords(record, {
          filePath,
          fallbackTimestamp,
          index,
          defaultSessionId,
          rolling
        })
      );
    }
  }
  return results;
}

function parseFile(
  filePath: string,
  fallbackTimestamp: number,
  budget?: { bytesRemaining: number }
): HostUsageRecord[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) return [];
  if (budget) {
    if (budget.bytesRemaining < stat.size) return [];
    budget.bytesRemaining -= stat.size;
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const defaultSessionId = defaultSessionIdForFile(filePath);
  const lowerPath = filePath.toLowerCase();
  if (lowerPath.endsWith('.jsonl') || lowerPath.endsWith('.ndjson')) {
    return parseJsonlText(text, filePath, fallbackTimestamp, defaultSessionId);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return extractRecords(parsed, {
      filePath,
      fallbackTimestamp,
      index: 0,
      defaultSessionId
    });
  } catch {
    return [];
  }
}

function defaultScanDirectories(homeDir: string): readonly string[] {
  return [
    path.join(homeDir, '.claude', 'projects'),
    path.join(homeDir, '.codex', 'sessions'),
    path.join(homeDir, '.gemini'),
    path.join(homeDir, '.config', 'opencode'),
    path.join(homeDir, '.local', 'share', 'opencode'),
    path.join(homeDir, '.pi', 'agent', 'sessions'),
    path.join(homeDir, '.dsh', 'sessions')
  ];
}

function walkFiles(
  root: string,
  excludeRoot: string | null,
  depth: number,
  candidates: FileCandidate[]
): void {
  if (candidates.length >= MAX_CANDIDATES || depth > RECURSION_DEPTH) return;
  const resolved = path.resolve(root);
  if (excludeRoot && isInside(resolved, excludeRoot)) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (candidates.length >= MAX_CANDIDATES) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(fullPath, excludeRoot, depth + 1, candidates);
      continue;
    }
    const lowerName = entry.name.toLowerCase();
    if (
      entry.isFile() &&
      (lowerName.endsWith('.jsonl') ||
        lowerName.endsWith('.ndjson') ||
        lowerName.endsWith('.json'))
    ) {
      try {
        const stat = fs.statSync(fullPath);
        candidates.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore files that vanish or are unreadable.
      }
    }
  }
}

export function createHostUsageScanner(
  options: { readonly hostHomeDir?: string } = {}
): HostUsageScannerPort {
  return {
    scan(scanOptions: HostUsageScanOptions = {}): readonly HostUsageRecord[] {
      const hostHomeDir = path.resolve(
        scanOptions.hostHomeDir ?? options.hostHomeDir ?? os.homedir()
      );
      const excludeRoot = scanOptions.excludeDataDir
        ? path.resolve(scanOptions.excludeDataDir)
        : null;
      const directories =
        scanOptions.directories && scanOptions.directories.length > 0
          ? scanOptions.directories.map((directory) => path.resolve(directory))
          : defaultScanDirectories(hostHomeDir);
      const candidates: FileCandidate[] = [];
      for (const directory of directories) {
        walkFiles(directory, excludeRoot, 0, candidates);
      }
      candidates.sort((left, right) => {
        if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
        return right.filePath.localeCompare(left.filePath);
      });
      const found: HostUsageRecord[] = [];
      const budget = { bytesRemaining: MAX_TOTAL_BYTES };
      let parsedFiles = 0;
      for (const candidate of candidates) {
        if (parsedFiles >= MAX_FILES || budget.bytesRemaining <= 0) break;
        const before = budget.bytesRemaining;
        found.push(...parseFile(candidate.filePath, candidate.mtimeMs, budget));
        if (budget.bytesRemaining < before) parsedFiles += 1;
      }
      return found;
    }
  };
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  HostUsageRecord,
  HostUsageScanOptions,
  HostUsageScannerPort
} from './usage-ports.js';

const MAX_FILES = 800;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const RECURSION_DEPTH = 6;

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

function runtimeFromPath(filePath: string, explicit?: string): string {
  if (explicit) return explicit;
  const normalized = filePath.toLowerCase();
  if (normalized.includes(`${path.sep}.claude${path.sep}`) || normalized.includes('/.claude/')) {
    return 'claude';
  }
  if (normalized.includes(`${path.sep}.codex${path.sep}`) || normalized.includes('/.codex/')) {
    return 'codex';
  }
  if (normalized.includes(`${path.sep}.gemini${path.sep}`) || normalized.includes('/.gemini/')) {
    return 'antigravity';
  }
  if (normalized.includes('opencode')) return 'opencode';
  if (normalized.includes(`${path.sep}.pi${path.sep}`) || normalized.includes('/.pi/')) {
    return 'pi';
  }
  if (normalized.includes('muse')) return 'muse';
  return 'local';
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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

function extractRecords(
  value: unknown,
  context: {
    readonly filePath: string;
    readonly fallbackTimestamp: number;
    readonly index: number;
    readonly defaultSessionId: string;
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
  const inputTokens = numberField(usageSource, [
    'input_tokens',
    'inputTokens',
    'prompt_tokens',
    'promptTokens'
  ]);
  const outputTokens = numberField(usageSource, [
    'output_tokens',
    'outputTokens',
    'completion_tokens',
    'completionTokens'
  ]);
  const cacheReadTokens = numberField(usageSource, [
    'cache_read_input_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
    'cacheRead',
    'cached_input_tokens',
    'cachedInputTokens'
  ]);
  const cacheWriteTokens = numberField(usageSource, [
    'cache_creation_input_tokens',
    'cacheWriteTokens',
    'cache_write_tokens',
    'cacheWrite',
    'cache_creation_tokens'
  ]);
  let hadUsage = false;
  if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0) {
    hadUsage = true;
    const messageRecord = asObject(record.message) ?? record;
    const responseRecord = asObject(record.response);
    const payloadRecord = asObject(record.payload);
    const infoRecord = asObject(record.info);
    const model =
      stringField(record, ['model', 'modelId', 'model_name']) ??
      (messageRecord !== record ? stringField(messageRecord, ['model', 'modelId']) : undefined) ??
      (responseRecord ? stringField(responseRecord, ['model', 'modelId']) : undefined) ??
      (payloadRecord ? stringField(payloadRecord, ['model', 'modelId']) : undefined) ??
      (infoRecord ? stringField(infoRecord, ['model', 'modelId']) : undefined) ??
      (asObject(record.payload)?.info
        ? stringField(asObject(asObject(record.payload)!.info)!, ['model', 'modelId'])
        : undefined) ??
      'unknown';
    const sessionRecord = payloadRecord ?? messageRecord;
    results.push({
      sessionId:
        stringField(record, ['sessionId', 'session_id', 'conversationId', 'conversation_id']) ??
        (payloadRecord
          ? stringField(payloadRecord, ['sessionId', 'session_id', 'conversationId', 'conversation_id'])
          : undefined) ??
        stringField(messageRecord, ['sessionId', 'session_id', 'conversationId']) ??
        stringField(sessionRecord, ['sessionId', 'session_id', 'conversationId']) ??
        context.defaultSessionId,
      requestId:
        stringField(record, ['requestId', 'request_id', 'id', 'uuid']) ??
        (payloadRecord
          ? stringField(payloadRecord, ['requestId', 'request_id', 'id', 'uuid'])
          : undefined) ??
        stringField(messageRecord, ['requestId', 'request_id', 'id']) ??
        `${path.basename(context.filePath)}-${context.index}`,
      runtimeId: runtimeFromPath(
        context.filePath,
        stringField(record, ['runtimeId', 'runtime', 'source']) ??
          (payloadRecord ? stringField(payloadRecord, ['runtimeId', 'runtime', 'source']) : undefined)
      ),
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
          messageRecord.timestamp ??
          messageRecord.createdAt ??
          responseRecord?.timestamp ??
          payloadRecord?.timestamp ??
          payloadRecord?.createdAt,
        context.fallbackTimestamp
      ),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outcome:
        stringField(record, ['outcome', 'status']) ??
        (messageRecord !== record ? stringField(messageRecord, ['outcome', 'status']) : undefined) ??
        (payloadRecord ? stringField(payloadRecord, ['outcome', 'status']) : undefined) ??
        'completed',
      logPath: context.filePath
    });
  }
  for (const key of ['messages', 'events', 'entries', 'turns', 'records', 'items', 'requests', 'sessions', 'data', 'usageEvents', 'tokenEvents', 'payload']) {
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
  const defaultSessionId = `local:${path.basename(filePath).replace(/\.[^.]+$/, '')}`;
  const contextBase = {
    filePath,
    fallbackTimestamp,
    defaultSessionId
  };
  if (filePath.endsWith('.jsonl') || filePath.endsWith('.ndjson')) {
    const results: HostUsageRecord[] = [];
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!.trim();
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        results.push(...extractRecords(parsed, { ...contextBase, index }));
      } catch {
        // Ignore malformed JSONL lines.
      }
    }
    return results;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return extractRecords(parsed, { ...contextBase, index: 0 });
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
  files: string[]
): void {
  if (files.length >= MAX_FILES || depth > RECURSION_DEPTH) return;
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
    if (files.length >= MAX_FILES) return;
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkFiles(fullPath, excludeRoot, depth + 1, files);
      continue;
    }
    if (
      entry.isFile() &&
      (entry.name.endsWith('.jsonl') ||
        entry.name.endsWith('.ndjson') ||
        entry.name.endsWith('.json'))
    ) {
      files.push(fullPath);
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
      const files: string[] = [];
      for (const directory of directories) {
        walkFiles(directory, excludeRoot, 0, files);
      }
      const found: HostUsageRecord[] = [];
      const budget = { bytesRemaining: MAX_TOTAL_BYTES };
      for (const filePath of files) {
        if (budget.bytesRemaining <= 0) break;
        let fallbackMs = Date.now();
        try {
          fallbackMs = fs.statSync(filePath).mtimeMs;
        } catch {
          // Keep current time fallback.
        }
        found.push(...parseFile(filePath, fallbackMs, budget));
      }
      return found;
    }
  };
}

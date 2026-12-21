import type {
  HostUsageRecord,
  HostUsageScannerPort,
  SideraUsageReaderPort,
  SideraUsageRecord,
  UsageAnalyticsResponse,
  UsageBreakdownRow,
  UsageModelBucket,
  UsageSeriesPoint,
  UsageTotals
} from '../../shared/usage-ports.js';

export type UsageScope = 'all' | 'sidera' | 'local';

export interface UsageAnalyticsQuery {
  readonly kind: string;
  readonly days: number;
  readonly scope: UsageScope;
  readonly provider: string | null;
  readonly refresh: boolean;
}

export interface UsageSnapshot {
  readonly computedAt: string;
  readonly sidera: readonly SideraUsageRecord[];
  readonly local: readonly HostUsageRecord[];
}

export interface UsageAnalyticsManager {
  getAnalytics(query: UsageAnalyticsQuery): Promise<UsageAnalyticsResponse>;
  invalidate(): void;
}

interface ModelPrice {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly cacheReadPerMillion: number;
  readonly cacheWritePerMillion: number;
}

interface NormalizedUsageRecord {
  readonly source: 'sidera' | 'local';
  readonly sessionId: string;
  readonly runtimeId: string;
  readonly model: string;
  readonly provider: string;
  readonly timestampMs: number;
  readonly dateKey: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly unpriced: boolean;
  readonly failed: boolean;
  readonly roleId: string | null;
  readonly roleName: string | null;
}

interface TotalsAccumulator {
  readonly sessions: Set<string>;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
  unpricedRequests: number;
  failedRequests: number;
  completedRequests: number;
}

interface BreakdownAccumulator {
  readonly totals: TotalsAccumulator;
  readonly model?: string;
  readonly provider?: string;
  readonly runtimeKind?: string;
  readonly roleId?: string | null;
  readonly roleName?: string | null;
}

interface ModelBucketAccumulator {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
}

interface SourceStats {
  readonly totals: TotalsAccumulator;
  readonly byModel: Map<string, BreakdownAccumulator>;
  readonly byProvider: Map<string, BreakdownAccumulator>;
  readonly byRuntimeKind: Map<string, BreakdownAccumulator>;
  readonly byRole: Map<string, BreakdownAccumulator>;
  readonly series: Array<{
    readonly totals: TotalsAccumulator;
    readonly byModel: Map<string, ModelBucketAccumulator>;
  }>;
}

function createTotalsAccumulator(): TotalsAccumulator {
  return {
    sessions: new Set<string>(),
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    unpricedRequests: 0,
    failedRequests: 0,
    completedRequests: 0
  };
}

function createModelBucketAccumulator(): ModelBucketAccumulator {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUsd: 0
  };
}

function finalizeTotals(acc: TotalsAccumulator): UsageTotals {
  return {
    sessions: acc.sessions.size,
    requests: acc.requests,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens: acc.inputTokens + acc.outputTokens,
    costUsd: acc.costUsd,
    cacheSavingsUsd: acc.cacheSavingsUsd,
    unpricedRequests: acc.unpricedRequests,
    failedRequests: acc.failedRequests,
    completedRequests: acc.completedRequests,
    cacheHitRate: acc.inputTokens > 0 ? acc.cacheReadTokens / acc.inputTokens : 0
  };
}

function addTotals(left: UsageTotals, right: UsageTotals): UsageTotals {
  const inputTokens = left.inputTokens + right.inputTokens;
  return {
    sessions: left.sessions + right.sessions,
    requests: left.requests + right.requests,
    inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    totalTokens: left.inputTokens + right.inputTokens + left.outputTokens + right.outputTokens,
    costUsd: left.costUsd + right.costUsd,
    cacheSavingsUsd: left.cacheSavingsUsd + right.cacheSavingsUsd,
    unpricedRequests: left.unpricedRequests + right.unpricedRequests,
    failedRequests: left.failedRequests + right.failedRequests,
    completedRequests: left.completedRequests + right.completedRequests,
    cacheHitRate:
      inputTokens > 0 ? (left.cacheReadTokens + right.cacheReadTokens) / inputTokens : 0
  };
}

function addModelBucket(left: UsageModelBucket, right: UsageModelBucket): UsageModelBucket {
  return {
    requests: left.requests + right.requests,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    costUsd: left.costUsd + right.costUsd
  };
}

function nonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function resolveProvider(model: string, runtimeId: string): string {
  const normalizedModel = model.toLowerCase();
  const normalizedRuntime = runtimeId.toLowerCase();
  if (
    normalizedModel.includes('claude') ||
    normalizedModel.includes('anthropic') ||
    normalizedModel.includes('sonnet') ||
    normalizedModel.includes('opus') ||
    normalizedModel.includes('haiku')
  ) {
    return 'anthropic';
  }
  if (
    normalizedModel.startsWith('gpt') ||
    normalizedModel.includes('openai') ||
    normalizedModel.includes('codex') ||
    /^o[134](?:[-.]|$)/.test(normalizedModel) ||
    normalizedModel.includes('o3-') ||
    normalizedModel.includes('o4-')
  ) {
    return 'openai';
  }
  if (normalizedModel.includes('gemini') || normalizedModel.includes('google')) {
    return 'google';
  }
  if (normalizedModel.includes('deepseek')) return 'deepseek';
  if (normalizedModel.length > 0 && normalizedModel !== 'unknown') return 'unknown';
  if (normalizedRuntime === 'claude') return 'anthropic';
  if (normalizedRuntime === 'codex') return 'openai';
  if (normalizedRuntime === 'antigravity') return 'google';
  return 'unknown';
}

function findModelPrice(model: string): ModelPrice | null {
  const m = model.trim().toLowerCase();
  if (m.length === 0 || m === 'unknown') return null;

  if (
    m.includes('claude') ||
    m.includes('sonnet') ||
    m.includes('opus') ||
    m.includes('haiku') ||
    m.includes('anthropic')
  ) {
    if (m.includes('opus')) {
      return {
        inputPerMillion: 15,
        outputPerMillion: 75,
        cacheReadPerMillion: 1.5,
        cacheWritePerMillion: 18.75
      };
    }
    if (m.includes('haiku')) {
      return {
        inputPerMillion: 0.8,
        outputPerMillion: 4,
        cacheReadPerMillion: 0.08,
        cacheWritePerMillion: 1
      };
    }
    return {
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75
    };
  }

  if (
    m.includes('gpt') ||
    m.includes('openai') ||
    m.includes('codex') ||
    /^o[134](?:[-.]|$)/.test(m) ||
    m.includes('o3-') ||
    m.includes('o4-')
  ) {
    if (m.includes('gpt-6')) {
      return {
        inputPerMillion: 2,
        outputPerMillion: 10,
        cacheReadPerMillion: 0.5,
        cacheWritePerMillion: 2
      };
    }
    if (m.includes('gpt-5')) {
      return {
        inputPerMillion: 1.25,
        outputPerMillion: 10,
        cacheReadPerMillion: 0.125,
        cacheWritePerMillion: 1.25
      };
    }
    if (m.includes('gpt-4.1-mini')) {
      return {
        inputPerMillion: 0.4,
        outputPerMillion: 1.6,
        cacheReadPerMillion: 0.1,
        cacheWritePerMillion: 0.4
      };
    }
    if (m.includes('gpt-4.1')) {
      return {
        inputPerMillion: 2,
        outputPerMillion: 8,
        cacheReadPerMillion: 0.5,
        cacheWritePerMillion: 2
      };
    }
    if (m.includes('gpt-4o-mini')) {
      return {
        inputPerMillion: 0.15,
        outputPerMillion: 0.6,
        cacheReadPerMillion: 0.075,
        cacheWritePerMillion: 0.15
      };
    }
    if (m.includes('gpt-4o')) {
      return {
        inputPerMillion: 2.5,
        outputPerMillion: 10,
        cacheReadPerMillion: 1.25,
        cacheWritePerMillion: 2.5
      };
    }
    if (m.includes('o4-mini')) {
      return {
        inputPerMillion: 1.1,
        outputPerMillion: 4.4,
        cacheReadPerMillion: 0.275,
        cacheWritePerMillion: 1.1
      };
    }
    if (m.includes('o3')) {
      return {
        inputPerMillion: 2,
        outputPerMillion: 8,
        cacheReadPerMillion: 0.5,
        cacheWritePerMillion: 2
      };
    }
    if (m.includes('codex')) {
      return {
        inputPerMillion: 1.5,
        outputPerMillion: 6,
        cacheReadPerMillion: 0.375,
        cacheWritePerMillion: 1.5
      };
    }
    return null;
  }

  if (m.includes('gemini') || m.includes('google')) {
    if (m.includes('flash')) {
      return {
        inputPerMillion: 0.15,
        outputPerMillion: 0.6,
        cacheReadPerMillion: 0.0375,
        cacheWritePerMillion: 0.15
      };
    }
    return {
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.3125,
      cacheWritePerMillion: 1.25
    };
  }

  if (m.includes('deepseek')) {
    if (m.includes('reasoner') || /(?:^|[-_])r1(?:$|[-_])/.test(m)) {
      return {
        inputPerMillion: 0.55,
        outputPerMillion: 9,
        cacheReadPerMillion: 0.14,
        cacheWritePerMillion: 0.55
      };
    }
    return {
      inputPerMillion: 0.27,
      outputPerMillion: 1.1,
      cacheReadPerMillion: 0.07,
      cacheWritePerMillion: 0.27
    };
  }

  return null;
}

function isFailedOutcome(outcome: string | undefined): boolean {
  if (!outcome) return false;
  const normalized = outcome.trim().toLowerCase();
  if (normalized.length === 0) return false;
  return (
    normalized.includes('fail') ||
    normalized.includes('error') ||
    normalized.includes('abort') ||
    normalized.includes('cancel') ||
    normalized.includes('timeout') ||
    normalized.includes('timed_out') ||
    normalized === 'interrupted'
  );
}

function dateKeyFromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeRecord(
  source: 'sidera' | 'local',
  raw: SideraUsageRecord | HostUsageRecord
): NormalizedUsageRecord | null {
  const timestampMs = Date.parse(raw.timestamp);
  if (Number.isNaN(timestampMs)) return null;
  const runtimeId = (raw.runtimeId ?? '').trim().toLowerCase() || 'unknown';
  const rawModel = typeof raw.model === 'string' ? raw.model.trim() : '';
  const model = rawModel.length > 0 ? rawModel : 'unknown';
  const provider = resolveProvider(model, runtimeId);
  const inputTokens = nonNegativeNumber(raw.inputTokens);
  const outputTokens = nonNegativeNumber(raw.outputTokens);
  const cacheReadTokens = nonNegativeNumber(raw.cacheReadTokens);
  const cacheWriteTokens = nonNegativeNumber(raw.cacheWriteTokens);
  const price = findModelPrice(model);
  let costUsd = 0;
  let cacheSavingsUsd = 0;
  if (price) {
    costUsd =
      (inputTokens * price.inputPerMillion +
        outputTokens * price.outputPerMillion +
        cacheReadTokens * price.cacheReadPerMillion +
        cacheWriteTokens * price.cacheWritePerMillion) /
      1_000_000;
    cacheSavingsUsd =
      (cacheReadTokens * Math.max(0, price.inputPerMillion - price.cacheReadPerMillion)) /
      1_000_000;
  }
  const roleId =
    source === 'sidera'
      ? ((raw as SideraUsageRecord).profileId ?? null)
      : ((raw as HostUsageRecord).roleId ?? null);
  const roleName =
    source === 'sidera'
      ? ((raw as SideraUsageRecord).roleName ?? null)
      : ((raw as HostUsageRecord).roleName ?? null);
  return {
    source,
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : 'unknown',
    runtimeId,
    model,
    provider,
    timestampMs,
    dateKey: dateKeyFromMs(timestampMs),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    costUsd,
    cacheSavingsUsd,
    unpriced: price === null,
    failed: isFailedOutcome(raw.outcome),
    roleId: roleId && roleId.trim().length > 0 ? roleId.trim() : null,
    roleName: roleName && roleName.trim().length > 0 ? roleName.trim() : null
  };
}

function addToTotals(acc: TotalsAccumulator, record: NormalizedUsageRecord): void {
  acc.sessions.add(`${record.source}\u0000${record.sessionId}`);
  acc.requests += 1;
  acc.inputTokens += record.inputTokens;
  acc.outputTokens += record.outputTokens;
  acc.cacheReadTokens += record.cacheReadTokens;
  acc.cacheWriteTokens += record.cacheWriteTokens;
  acc.costUsd += record.costUsd;
  acc.cacheSavingsUsd += record.cacheSavingsUsd;
  if (record.unpriced) acc.unpricedRequests += 1;
  if (record.failed) acc.failedRequests += 1;
  else acc.completedRequests += 1;
}

function addToModelBucket(acc: ModelBucketAccumulator, record: NormalizedUsageRecord): void {
  acc.requests += 1;
  acc.inputTokens += record.inputTokens;
  acc.outputTokens += record.outputTokens;
  acc.cacheReadTokens += record.cacheReadTokens;
  acc.totalTokens += record.totalTokens;
  acc.costUsd += record.costUsd;
}

function ensureBreakdown(
  map: Map<string, BreakdownAccumulator>,
  key: string,
  meta: Pick<BreakdownAccumulator, 'model' | 'provider' | 'runtimeKind' | 'roleId' | 'roleName'>
): BreakdownAccumulator {
  let entry = map.get(key);
  if (!entry) {
    entry = { totals: createTotalsAccumulator(), ...meta };
    map.set(key, entry);
  }
  return entry;
}

function createSourceStats(dayCount: number): SourceStats {
  return {
    totals: createTotalsAccumulator(),
    byModel: new Map(),
    byProvider: new Map(),
    byRuntimeKind: new Map(),
    byRole: new Map(),
    series: Array.from({ length: dayCount }, () => ({
      totals: createTotalsAccumulator(),
      byModel: new Map<string, ModelBucketAccumulator>()
    }))
  };
}

function accumulateSourceStats(
  stats: SourceStats,
  record: NormalizedUsageRecord,
  dayIndexByKey: ReadonlyMap<string, number>
): void {
  addToTotals(stats.totals, record);
  addToTotals(
    ensureBreakdown(stats.byModel, record.model, {
      model: record.model,
      provider: record.provider
    }).totals,
    record
  );
  addToTotals(
    ensureBreakdown(stats.byProvider, record.provider, {
      provider: record.provider
    }).totals,
    record
  );
  addToTotals(
    ensureBreakdown(stats.byRuntimeKind, record.runtimeId, {
      runtimeKind: record.runtimeId
    }).totals,
    record
  );
  const roleKey = record.roleId ?? record.roleName ?? 'unattributed';
  addToTotals(
    ensureBreakdown(stats.byRole, roleKey, {
      roleId: record.roleId,
      roleName: record.roleName
    }).totals,
    record
  );
  const dayIndex = dayIndexByKey.get(record.dateKey);
  if (dayIndex !== undefined) {
    const day = stats.series[dayIndex];
    if (day) {
      addToTotals(day.totals, record);
      let bucket = day.byModel.get(record.model);
      if (!bucket) {
        bucket = createModelBucketAccumulator();
        day.byModel.set(record.model, bucket);
      }
      addToModelBucket(bucket, record);
    }
  }
}

function finalizeModelBucket(acc: ModelBucketAccumulator): UsageModelBucket {
  return { ...acc };
}

function combineBreakdownMaps(
  maps: readonly Map<string, BreakdownAccumulator>[]
): readonly UsageBreakdownRow[] {
  const combined = new Map<string, { meta: BreakdownAccumulator; total: UsageTotals }>();
  for (const map of maps) {
    for (const [key, entry] of map) {
      const finalized = finalizeTotals(entry.totals);
      const existing = combined.get(key);
      if (!existing) {
        combined.set(key, { meta: entry, total: finalized });
      } else {
        combined.set(key, {
          meta: existing.meta,
          total: addTotals(existing.total, finalized)
        });
      }
    }
  }
  const rows: UsageBreakdownRow[] = [];
  for (const [key, value] of combined) {
    const meta = value.meta;
    rows.push({
      key,
      label:
        meta.roleName ??
        meta.roleId ??
        meta.model ??
        meta.provider ??
        meta.runtimeKind ??
        key,
      ...value.total,
      ...(meta.model !== undefined ? { model: meta.model } : {}),
      ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
      ...(meta.runtimeKind !== undefined ? { runtimeKind: meta.runtimeKind } : {}),
      ...(meta.roleId !== undefined ? { roleId: meta.roleId } : {}),
      ...(meta.roleName !== undefined ? { roleName: meta.roleName } : {})
    });
  }
  return rows.sort((a, b) => {
    if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    if (b.requests !== a.requests) return b.requests - a.requests;
    return a.key.localeCompare(b.key);
  });
}

function listDates(now: Date, days: number): readonly string[] {
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dates: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    dates.push(new Date(todayStart - offset * 86_400_000).toISOString().slice(0, 10));
  }
  return dates;
}

export function computeUsageAnalytics(
  snapshot: UsageSnapshot,
  query: UsageAnalyticsQuery,
  now: Date = new Date()
): UsageAnalyticsResponse {
  const dates = listDates(now, query.days);
  const dayIndexByKey = new Map(dates.map((date, index) => [date, index]));
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const windowStartMs = todayStart - (query.days - 1) * 86_400_000;
  const windowEndMs = todayStart + 86_400_000;
  const kindFilter = query.kind.trim().toLowerCase();
  const requestedProvider = query.provider?.trim().toLowerCase() ?? null;

  const normalized: NormalizedUsageRecord[] = [];
  for (const raw of snapshot.sidera) {
    const record = normalizeRecord('sidera', raw);
    if (!record) continue;
    if (record.timestampMs < windowStartMs || record.timestampMs >= windowEndMs) continue;
    if (kindFilter !== 'all' && record.runtimeId !== kindFilter) continue;
    normalized.push(record);
  }
  for (const raw of snapshot.local) {
    const record = normalizeRecord('local', raw);
    if (!record) continue;
    if (record.timestampMs < windowStartMs || record.timestampMs >= windowEndMs) continue;
    if (kindFilter !== 'all' && record.runtimeId !== kindFilter) continue;
    normalized.push(record);
  }

  const availableProviders = [...new Set(normalized.map((record) => record.provider))].sort(
    (a, b) => a.localeCompare(b)
  );

  const filtered = requestedProvider
    ? normalized.filter((record) => record.provider === requestedProvider)
    : normalized;
  const sideraStats = createSourceStats(query.days);
  const localStats = createSourceStats(query.days);
  for (const record of filtered) {
    accumulateSourceStats(record.source === 'sidera' ? sideraStats : localStats, record, dayIndexByKey);
  }

  const sideraTotals = finalizeTotals(sideraStats.totals);
  const localTotals = finalizeTotals(localStats.totals);
  const totals =
    query.scope === 'sidera'
      ? sideraTotals
      : query.scope === 'local'
        ? localTotals
        : addTotals(sideraTotals, localTotals);

  const activeStats: readonly SourceStats[] =
    query.scope === 'sidera'
      ? [sideraStats]
      : query.scope === 'local'
        ? [localStats]
        : [sideraStats, localStats];

  const series: UsageSeriesPoint[] = dates.map((date, dayIndex) => {
    let dayTotals: UsageTotals;
    if (query.scope === 'sidera') {
      dayTotals = finalizeTotals(sideraStats.series[dayIndex]!.totals);
    } else if (query.scope === 'local') {
      dayTotals = finalizeTotals(localStats.series[dayIndex]!.totals);
    } else {
      dayTotals = addTotals(
        finalizeTotals(sideraStats.series[dayIndex]!.totals),
        finalizeTotals(localStats.series[dayIndex]!.totals)
      );
    }
    const modelKeys = new Set<string>();
    for (const stats of activeStats) {
      for (const key of stats.series[dayIndex]!.byModel.keys()) modelKeys.add(key);
    }
    const byModel: Record<string, UsageModelBucket> = {};
    for (const modelKey of [...modelKeys].sort((a, b) => a.localeCompare(b))) {
      let bucket: UsageModelBucket | null = null;
      for (const stats of activeStats) {
        const rawBucket = stats.series[dayIndex]!.byModel.get(modelKey);
        if (!rawBucket) continue;
        const finalized = finalizeModelBucket(rawBucket);
        bucket = bucket ? addModelBucket(bucket, finalized) : finalized;
      }
      if (bucket) byModel[modelKey] = bucket;
    }
    return {
      date,
      totals: dayTotals,
      byModel,
      tokens: dayTotals.totalTokens,
      costUsd: dayTotals.costUsd
    };
  });

  const byModel = combineBreakdownMaps(activeStats.map((stats) => stats.byModel));
  const byProvider = combineBreakdownMaps(activeStats.map((stats) => stats.byProvider));
  const byRuntimeKind = combineBreakdownMaps(activeStats.map((stats) => stats.byRuntimeKind));
  const byRole = combineBreakdownMaps(activeStats.map((stats) => stats.byRole));

  return {
    computedAt: snapshot.computedAt,
    days: query.days,
    scope: query.scope,
    kind: query.kind,
    provider: query.provider,
    totals,
    sourceTotals: {
      sidera: sideraTotals,
      local: localTotals
    },
    series,
    byModel,
    byProvider,
    byRuntimeKind,
    byRole,
    availableProviders
  };
}

export function createUsageAnalyticsManager(options: {
  readonly dataDir: string;
  readonly hostHomeDir?: string;
  readonly sideraUsageReader?: SideraUsageReaderPort;
  readonly hostUsageScanner?: HostUsageScannerPort;
  readonly cacheTtlMs?: number;
  readonly now?: () => Date;
}): UsageAnalyticsManager {
  const cacheTtlMs = options.cacheTtlMs ?? 10_000;
  const now = options.now ?? (() => new Date());
  let cache:
    | {
        readonly fetchedAtMs: number;
        readonly snapshot: UsageSnapshot;
      }
    | null = null;
  const responseCache = new Map<string, UsageAnalyticsResponse>();

  const loadSnapshot = async (): Promise<UsageSnapshot> => {
    let sidera: readonly SideraUsageRecord[] = [];
    if (options.sideraUsageReader) {
      try {
        const records = await options.sideraUsageReader.readUsage();
        if (Array.isArray(records)) sidera = [...records];
      } catch {
        sidera = [];
      }
    }
    let local: readonly HostUsageRecord[] = [];
    if (options.hostUsageScanner) {
      try {
        const records = await options.hostUsageScanner.scan({
          ...(options.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}),
          excludeDataDir: options.dataDir
        });
        if (Array.isArray(records)) local = [...records];
      } catch {
        local = [];
      }
    }
    let knownSessionIds = new Set<string>();
    if (options.sideraUsageReader?.readKnownSessionIds) {
      try {
        const known = await options.sideraUsageReader.readKnownSessionIds();
        if (Array.isArray(known)) {
          knownSessionIds = new Set(
            known.filter((id): id is string => typeof id === 'string' && id.length > 0)
          );
        }
      } catch {
        knownSessionIds = new Set();
      }
    }
    if (knownSessionIds.size > 0) {
      local = local.filter((record) => !knownSessionIds.has(record.sessionId));
    }
    return {
      computedAt: now().toISOString(),
      sidera,
      local
    };
  };

  return {
    async getAnalytics(query: UsageAnalyticsQuery): Promise<UsageAnalyticsResponse> {
      const currentMs = now().getTime();
      const expired = cache === null || currentMs - cache.fetchedAtMs > cacheTtlMs;
      if (query.refresh || expired) {
        const snapshot = await loadSnapshot();
        cache = {
          fetchedAtMs: now().getTime(),
          snapshot
        };
        responseCache.clear();
      }
      const cacheKey = JSON.stringify([
        query.kind,
        query.days,
        query.scope,
        query.provider
      ]);
      const cachedResponse = !query.refresh ? responseCache.get(cacheKey) : undefined;
      if (cachedResponse) return cachedResponse;
      const computed = computeUsageAnalytics(cache!.snapshot, query, now());
      responseCache.set(cacheKey, computed);
      if (responseCache.size > 64) {
        const oldest = responseCache.keys().next().value;
        if (oldest !== undefined) responseCache.delete(oldest);
      }
      return computed;
    },

    invalidate(): void {
      cache = null;
      responseCache.clear();
    }
  };
}

export interface AnalyticsModelSelection {
  readonly providerId: string;
  readonly modelId: string;
}

export type RuntimeAnalyticsDays = 7 | 30 | 90;
export type RuntimeAnalyticsScope = 'all' | 'sidera' | 'local';

export interface RuntimeAnalyticsQuery {
  readonly days?: RuntimeAnalyticsDays;
  readonly scope?: RuntimeAnalyticsScope;
  readonly kind?: 'all' | string;
  readonly provider?: string | null;
  readonly refresh?: boolean;
}

export interface RuntimeAnalyticsScopeCounter {
  readonly sessions: number;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsProviderOption {
  readonly providerId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsTotals {
  readonly sessions: number;
  readonly requests: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly running: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly pricedRequests: number;
  readonly unpricedRequests: number;
}

export interface RuntimeAnalyticsSeriesModelSlice {
  readonly modelKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsSeriesProviderSlice {
  readonly providerId: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsSeriesKindSlice {
  readonly kind: string;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RuntimeAnalyticsSeriesBucket {
  readonly date: string;
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly byModel: readonly RuntimeAnalyticsSeriesModelSlice[];
  readonly byProvider: readonly RuntimeAnalyticsSeriesProviderSlice[];
  readonly byRuntimeKind: readonly RuntimeAnalyticsSeriesKindSlice[];
}

export interface RuntimeAnalyticsModelRow {
  readonly modelKey: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly runtimeKinds: readonly string[];
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priced: boolean;
}

export interface RuntimeAnalyticsProviderRow {
  readonly providerId: string;
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly priced: boolean;
  readonly unpricedRequests: number;
}

export interface RuntimeAnalyticsKindRow {
  readonly kind: string;
  readonly sessions: number;
  readonly requests: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly priced: boolean;
  readonly unpricedRequests: number;
}

export interface RuntimeAnalyticsRoleRow {
  readonly roleId: string;
  readonly name: string;
  readonly boundToRuntime: boolean;
  readonly runtimeKind?: string;
  readonly runtimeId?: string;
  readonly runtimeVersion?: string;
  readonly authSource?: string;
  readonly model?: AnalyticsModelSelection;
  readonly sessions: number;
  readonly requests: number;
  readonly activeExecutions: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly tokenShare: number | null;
  readonly lastUsedAt?: string;
}

export interface RuntimeAnalyticsSummary {
  readonly kind: 'all' | string;
  readonly days: RuntimeAnalyticsDays;
  readonly scope: RuntimeAnalyticsScope;
  readonly providerFilter: string | null;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly computedAt: string;
  readonly stale: boolean;
  readonly refreshing: boolean;
  readonly availableProviders: readonly RuntimeAnalyticsProviderOption[];
  readonly scopeTotals: {
    readonly all: RuntimeAnalyticsScopeCounter;
    readonly sidera: RuntimeAnalyticsScopeCounter;
    readonly local: RuntimeAnalyticsScopeCounter;
  };
  readonly totals: RuntimeAnalyticsTotals;
  readonly series: readonly RuntimeAnalyticsSeriesBucket[];
  readonly byModel: readonly RuntimeAnalyticsModelRow[];
  readonly byProvider: readonly RuntimeAnalyticsProviderRow[];
  readonly byRuntimeKind: readonly RuntimeAnalyticsKindRow[];
  readonly byRole: readonly RuntimeAnalyticsRoleRow[];
}

export interface RuntimeUsageAnalytics {
  getSummary(query?: RuntimeAnalyticsQuery): Promise<RuntimeAnalyticsSummary>;
  warmup(): Promise<void>;
  invalidate(): void;
  close(): Promise<void>;
}

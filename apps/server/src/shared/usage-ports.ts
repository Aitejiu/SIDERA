export interface SideraUsageRecord {
  readonly sessionId: string;
  readonly nativeSessionId?: string;
  readonly requestId?: string;
  readonly runtimeId: string;
  readonly providerId?: string | null;
  readonly model: string;
  readonly profileId?: string;
  readonly roleName?: string;
  readonly timestamp: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
  readonly outcome?: 'completed' | 'failed' | 'aborted' | 'running';
}

export interface SideraRoleCatalogSummary {
  readonly roleId: string;
  readonly name: string;
  readonly runtimeKind?: string;
  readonly runtimeId?: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly activeExecutions?: number;
}

export interface SideraUsageReaderPort {
  readUsage(): Promise<readonly SideraUsageRecord[]> | readonly SideraUsageRecord[];
  readKnownSessionIds?(): Promise<readonly string[]> | readonly string[];
  readKnownSessionIdsByKind?():
    | Promise<Readonly<Record<string, readonly string[]>>>
    | Readonly<Record<string, readonly string[]>>;
  listRoleSummaries?():
    | Promise<readonly SideraRoleCatalogSummary[]>
    | readonly SideraRoleCatalogSummary[];
}

export interface HostUsageRecord {
  readonly sessionId: string;
  readonly requestId?: string;
  readonly runtimeId: string;
  readonly model: string;
  readonly roleId?: string;
  readonly roleName?: string;
  readonly timestamp: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outcome?: string;
  readonly logPath?: string;
}

export interface HostUsageScanOptions {
  readonly hostHomeDir?: string;
  readonly excludeDataDir?: string;
  readonly directories?: readonly string[];
}

export interface HostUsageScannerPort {
  scan(options?: HostUsageScanOptions): Promise<readonly HostUsageRecord[]> | readonly HostUsageRecord[];
}

export interface UsageTotals {
  readonly sessions: number;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly unpricedRequests: number;
  readonly failedRequests: number;
  readonly completedRequests: number;
  readonly cacheHitRate: number;
}

export interface UsageModelBucket {
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface UsageSeriesPoint {
  readonly date: string;
  readonly totals: UsageTotals;
  readonly byModel: Readonly<Record<string, UsageModelBucket>>;
  readonly tokens: number;
  readonly costUsd: number;
}

export interface UsageBreakdownRow extends UsageTotals {
  readonly key: string;
  readonly label: string;
  readonly model?: string;
  readonly provider?: string;
  readonly runtimeKind?: string;
  readonly roleId?: string | null;
  readonly roleName?: string | null;
}

export interface UsageAnalyticsResponse {
  readonly computedAt: string;
  readonly days: number;
  readonly scope: 'all' | 'sidera' | 'local';
  readonly kind: string;
  readonly provider: string | null;
  readonly totals: UsageTotals;
  readonly sourceTotals: {
    readonly sidera: UsageTotals;
    readonly local: UsageTotals;
  };
  readonly series: readonly UsageSeriesPoint[];
  readonly byModel: readonly UsageBreakdownRow[];
  readonly byProvider: readonly UsageBreakdownRow[];
  readonly byRuntimeKind: readonly UsageBreakdownRow[];
  readonly byRole: readonly UsageBreakdownRow[];
  readonly availableProviders: readonly string[];
}

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  RuntimeConfiguredProvider,
  RuntimeDescriptor,
  RuntimeEngine,
  RuntimeModelEntry,
  RuntimeProbeResult,
  RuntimeUpdateInfo
} from '@sidera/runtime';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';
import { asRecord, badRequest, notFound, optionalRecord } from '../../shared/http-errors.js';
import type { OarVersionCheckerPort } from '../../shared/oar-version-checker.js';
import type {
  HostUsageScannerPort,
  SideraRoleCatalogSummary,
  SideraUsageReaderPort,
  SideraUsageRecord
} from '../../shared/usage-ports.js';
import { getRuntimeBrand, listRuntimeBrands } from '../../shared/runtime-brands.js';
import { isUiClientRequest, wrapUiData, type UiEventBus } from '../../shared/ui-events.js';
import {
  RuntimeStatusCache,
  type RuntimeNativeStatus
} from './runtime-status-cache.js';
import {
  createHostRuntimeUpdater,
  type RuntimeInstallation,
  type RuntimeUpdateJobSnapshot,
  type V2UpdaterHostPort
} from './runtime-updater.js';
import {
  createRuntimeUsageAnalyticsService,
  type RuntimeAnalyticsQuery,
  type RuntimeAnalyticsScope,
  type RuntimeAnalyticsSummary,
  type RuntimeUsageAnalytics
} from './usage-analytics/index.js';

export type { RuntimeUpdateJobSnapshot as RuntimeUpdateJob } from './runtime-updater.js';
export type {
  RuntimeAnalyticsQuery as UsageAnalyticsQuery,
  RuntimeAnalyticsScope as UsageScope
} from './usage-analytics/index.js';

export interface RuntimeSettingsFile {
  readonly version: 1;
  readonly binaryPaths: Record<string, string>;
  readonly preferences?: Record<string, string>;
}

interface RuntimeSettingsState {
  readonly version: 1;
  readonly binaryPaths: Record<string, string>;
  readonly preferences: Record<string, string>;
}

export interface RuntimeHealthState {
  readonly healthy: boolean;
  readonly issueReason: string | null;
}

export function evaluateRuntimeHealth(entry: {
  readonly descriptor: RuntimeDescriptor;
  readonly probe: RuntimeProbeResult | null;
  readonly binaryPath: string | null;
}): RuntimeHealthState {
  if (entry.binaryPath !== null && entry.probe?.installed !== true) {
    return {
      healthy: false,
      issueReason: '已登记的可执行文件路径不可用或探测失败'
    };
  }
  if (entry.probe?.installed === true && entry.probe.meetsMinVersion === false) {
    return {
      healthy: false,
      issueReason: entry.descriptor.minVersion
        ? `版本低于最低要求（当前 ${entry.probe.version || '未知'}，需 >= ${entry.descriptor.minVersion}）`
        : '当前安装版本不受支持'
    };
  }
  return { healthy: true, issueReason: null };
}

export interface RuntimeOverviewEntry extends RuntimeHealthState {
  readonly id: string;
  readonly descriptor: RuntimeDescriptor;
  readonly probe: RuntimeProbeResult | null;
  readonly binaryPath: string | null;
}

export interface RuntimesModuleOptions {
  readonly runtimeEngine: RuntimeEngine;
  readonly dataDir: string;
  readonly runtimeHostEnv: NodeJS.ProcessEnv;
  readonly oarVersionChecker: OarVersionCheckerPort;
  readonly checkUpdateTimeoutMs?: number;
  readonly sideraUsageReader?: SideraUsageReaderPort;
  readonly hostUsageScanner?: HostUsageScannerPort;
  readonly hostHomeDir?: string;
  readonly usageCacheTtlMs?: number;
  readonly isRuntimeBusy?: (runtimeId: string) => boolean | Promise<boolean>;
  readonly uiEvents?: UiEventBus;
}

export interface RuntimesModule {
  readonly name: 'runtimes';
  register(app: FastifyInstance): void;
  dispose(): void;
}

const ANTIGRAVITY_FALLBACK_MODEL: RuntimeModelEntry = {
  id: 'gemini-4-neon',
  label: 'Gemini 4 Neon'
};

type RuntimeModelWithDefault = RuntimeModelEntry & {
  readonly isDefault?: boolean;
};

export interface UiRuntimeInstall extends RuntimeHealthState {
  readonly runtimeId: string;
  readonly kind: string;
  readonly version: string;
  readonly executablePath: string;
  readonly installed: boolean;
  readonly brand: ReturnType<typeof getRuntimeBrand>;
  readonly capabilities: {
    readonly version: { readonly status: 'supported' | 'unsupported' };
    readonly session: { readonly status: 'supported' };
    readonly execution: { readonly status: 'supported' };
    readonly resources: { readonly status: 'supported' | 'unsupported' };
    readonly permissionModes: {
      readonly status: 'supported';
      readonly constraints: {
        readonly defaultMode: 'full-access';
        readonly supportedModes: readonly string[];
      };
    };
    readonly manualCompaction: { readonly status: 'supported' | 'unsupported' };
  };
}

export interface UiUpdateItem {
  readonly runtimeId: string;
  readonly kind: string;
  readonly status:
    | 'up_to_date'
    | 'update_available'
    | 'self_managed'
    | 'managed_externally'
    | 'unsupported'
    | 'check_failed';
  readonly installedVersion: string;
  readonly latestVersion: string;
  readonly updateAvailable: boolean;
  readonly canOneClickUpdate: boolean;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly checkedAt: string;
  readonly reason: string;
}

export interface UiUpdateJob {
  readonly jobId: string;
  readonly runtimeId: string;
  readonly kind: string;
  readonly status: RuntimeUpdateJobSnapshot['status'];
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly strategyLabel: string;
  readonly displayCommand: string;
  readonly outputSummary: string;
  readonly errorMessage: string;
  readonly queuedAt: string;
  readonly migratedRuntimeConfigIds: readonly string[];
  readonly preferenceMigrated: boolean;
  readonly updatedRuntimeId?: string | null;
  readonly updated?: boolean;
}

export function buildUiRuntimeInstall(entry: RuntimeOverviewEntry): UiRuntimeInstall {
  const descriptor = entry.descriptor as unknown as RuntimeDescriptor & {
    readonly label?: string;
    readonly supportsSkillMount?: boolean;
    readonly supportsMcpMount?: boolean;
    readonly supportsReadOnlyMode?: boolean;
    readonly supportsOsSandboxReadOnlyFallback?: boolean;
    readonly supportsManualCompaction?: boolean;
  };
  const capabilities = entry.probe?.capabilities;
  const hasResourceFlags =
    typeof descriptor.supportsSkillMount === 'boolean' ||
    typeof descriptor.supportsMcpMount === 'boolean';
  const supportsResources = hasResourceFlags
    ? descriptor.supportsSkillMount === true || descriptor.supportsMcpMount === true
    : capabilities !== undefined;
  const hasPermissionFlags =
    typeof descriptor.supportsReadOnlyMode === 'boolean' ||
    typeof descriptor.supportsOsSandboxReadOnlyFallback === 'boolean';
  const supportsPlan = hasPermissionFlags
    ? descriptor.supportsReadOnlyMode === true ||
      descriptor.supportsOsSandboxReadOnlyFallback === true
    : capabilities?.supportsNativeReadOnly === true ||
      capabilities?.supportsSandboxReadOnlyFallback === true;
  const supportsManualCompaction =
    typeof descriptor.supportsManualCompaction === 'boolean'
      ? descriptor.supportsManualCompaction
      : capabilities?.manualCompaction === true;
  return {
    runtimeId: entry.id,
    kind: entry.id,
    version: entry.probe?.version || '0.0.0',
    executablePath:
      entry.binaryPath ||
      entry.probe?.binaryPath ||
      entry.descriptor.binaryNames?.[0] ||
      entry.id,
    installed: Boolean(entry.probe?.installed || entry.binaryPath),
    healthy: entry.healthy,
    issueReason: entry.issueReason,
    brand: getRuntimeBrand(entry.id, descriptor.brand?.name || descriptor.label || entry.id),
    capabilities: {
      version: { status: entry.probe?.version ? 'supported' : 'unsupported' },
      session: { status: 'supported' },
      execution: { status: 'supported' },
      resources: { status: supportsResources ? 'supported' : 'unsupported' },
      permissionModes: {
        status: 'supported',
        constraints: {
          defaultMode: 'full-access',
          supportedModes: supportsPlan
            ? ['full-access', 'plan', 'inherit']
            : ['full-access', 'inherit']
        }
      },
      manualCompaction: {
        status: supportsManualCompaction ? 'supported' : 'unsupported'
      }
    }
  };
}

function toUiUpdateJob(job: RuntimeUpdateJobSnapshot): UiUpdateJob {
  return {
    jobId: job.jobId,
    runtimeId: job.runtimeId,
    kind: job.kind,
    status: job.status,
    previousVersion: job.previousVersion || '',
    currentVersion: job.currentVersion || '',
    targetVersion: job.targetVersion || '',
    strategyLabel: job.strategyLabel,
    displayCommand: job.displayCommand || '',
    outputSummary: job.outputSummary || '',
    errorMessage: job.errorMessage || job.reason || '',
    queuedAt: job.queuedAt,
    migratedRuntimeConfigIds: job.migratedRuntimeConfigIds ?? [],
    preferenceMigrated: job.preferenceMigrated,
    updatedRuntimeId: job.updatedRuntimeId,
    updated: job.updated
  };
}

function toCompatUpdateJob(job: RuntimeUpdateJobSnapshot): Record<string, unknown> {
  return {
    ...job,
    id: job.jobId,
    installedVersion: job.currentVersion ?? '',
    output: job.outputSummary ?? '',
    reason: job.reason ?? job.errorCode ?? null,
    message: job.errorMessage ?? ''
  };
}

function listUniqueJobSnapshots(updater: {
  getJobsSnapshot?(): Readonly<Record<string, RuntimeUpdateJobSnapshot>>;
}): readonly RuntimeUpdateJobSnapshot[] {
  const source = updater.getJobsSnapshot?.() ?? {};
  const unique = new Map<string, RuntimeUpdateJobSnapshot>();
  for (const job of Object.values(source)) {
    if (!job) continue;
    if (!unique.has(job.jobId)) unique.set(job.jobId, job);
  }
  return [...unique.values()].sort((left, right) =>
    right.queuedAt.localeCompare(left.queuedAt)
  );
}

function inferProviderId(runtimeId: string): string {
  switch (runtimeId) {
    case 'claude':
      return 'anthropic';
    case 'codex':
      return 'openai';
    case 'antigravity':
      return 'google';
    case 'dsh':
      return 'deepseek';
    case 'muse':
      return 'meta';
    default:
      return runtimeId;
  }
}

function parseUsageAnalyticsQuery(rawQuery: unknown): RuntimeAnalyticsQuery {
  const query = optionalRecord(rawQuery, 'Query parameters');
  let kind = 'all';
  if (query.kind !== undefined && query.kind !== null && query.kind !== '') {
    if (typeof query.kind !== 'string') {
      throw badRequest('kind must be a string');
    }
    const trimmed = query.kind.trim().toLowerCase();
    kind = trimmed.length > 0 ? trimmed : 'all';
  }

  let days: 7 | 30 | 90 = 30;
  if (query.days !== undefined && query.days !== null && query.days !== '') {
    const rawDays =
      typeof query.days === 'number'
        ? query.days
        : typeof query.days === 'string'
          ? Number(query.days)
          : Number.NaN;
    if (rawDays !== 7 && rawDays !== 30 && rawDays !== 90) {
      throw badRequest('days must be 7, 30, or 90');
    }
    days = rawDays;
  }

  let scope: RuntimeAnalyticsScope = 'all';
  if (query.scope !== undefined && query.scope !== null && query.scope !== '') {
    if (query.scope !== 'all' && query.scope !== 'sidera' && query.scope !== 'local') {
      throw badRequest('scope must be all, sidera, or local');
    }
    scope = query.scope;
  }

  let provider: string | null = null;
  if (query.provider !== undefined && query.provider !== null && query.provider !== '') {
    if (typeof query.provider !== 'string') {
      throw badRequest('provider must be a string');
    }
    const trimmed = query.provider.trim().toLowerCase();
    provider = trimmed.length === 0 || trimmed === 'all' ? null : trimmed;
  }

  let refresh = false;
  if (query.refresh !== undefined && query.refresh !== null && query.refresh !== '') {
    if (
      query.refresh === '1' ||
      query.refresh === 'true' ||
      query.refresh === 1 ||
      query.refresh === true
    ) {
      refresh = true;
    } else if (
      query.refresh === '0' ||
      query.refresh === 'false' ||
      query.refresh === 0 ||
      query.refresh === false
    ) {
      refresh = false;
    } else {
      throw badRequest('refresh must be 0 or 1');
    }
  }

  return { kind, days, scope, provider, refresh };
}

function mapLegacyTotals(input: {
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
  readonly succeeded: number;
  readonly failed: number;
  readonly cacheHitRate: number | null;
  readonly uncachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly baseCostUsd?: number;
  readonly pricedRequests?: number;
  readonly running?: number;
  readonly failedRequests?: number;
  readonly completedRequests?: number;
}): Record<string, unknown> {
  return {
    sessions: input.sessions,
    requests: input.requests,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheWriteTokens: input.cacheWriteTokens,
    totalTokens: input.totalTokens,
    costUsd: input.costUsd,
    cacheSavingsUsd: input.cacheSavingsUsd,
    unpricedRequests: input.unpricedRequests,
    failedRequests: input.failedRequests ?? input.failed,
    completedRequests: input.completedRequests ?? input.succeeded,
    cacheHitRate: input.cacheHitRate ?? 0,
    succeeded: input.succeeded,
    failed: input.failed,
    running: input.running ?? 0,
    uncachedInputTokens: input.uncachedInputTokens ?? 0,
    reasoningTokens: input.reasoningTokens ?? 0,
    baseCostUsd: input.baseCostUsd ?? 0,
    pricedRequests: input.pricedRequests ?? 0
  };
}

function toUiUsageResponse(summary: RuntimeAnalyticsSummary): Record<string, unknown> {
  return {
    computedAt: summary.computedAt,
    stale: summary.stale,
    refreshing: summary.refreshing,
    days: summary.days,
    scope: summary.scope,
    kind: summary.kind,
    availableProviders: summary.availableProviders.map((provider) => ({
      providerId: provider.providerId,
      requests: provider.requests,
      totalTokens: provider.totalTokens,
      costUsd: provider.costUsd
    })),
    totals: {
      sessions: summary.totals.sessions,
      requests: summary.totals.requests,
      succeeded: summary.totals.succeeded,
      failed: summary.totals.failed,
      running: summary.totals.running,
      inputTokens: summary.totals.inputTokens,
      uncachedInputTokens: summary.totals.uncachedInputTokens,
      cacheReadTokens: summary.totals.cacheReadTokens,
      cacheWriteTokens: summary.totals.cacheWriteTokens,
      outputTokens: summary.totals.outputTokens,
      reasoningTokens: summary.totals.reasoningTokens,
      totalTokens: summary.totals.totalTokens,
      cacheHitRate: summary.totals.cacheHitRate,
      costUsd: summary.totals.costUsd,
      baseCostUsd: summary.totals.baseCostUsd,
      cacheSavingsUsd: summary.totals.cacheSavingsUsd,
      pricedRequests: summary.totals.pricedRequests,
      unpricedRequests: summary.totals.unpricedRequests
    },
    series: summary.series.map((day) => ({
      date: day.date,
      sessions: day.sessions,
      requests: day.requests,
      totalTokens: day.totalTokens,
      costUsd: day.costUsd,
      byModel: day.byModel.map((slice) => ({
        modelKey: slice.modelKey,
        providerId: slice.providerId,
        modelId: slice.modelId,
        requests: slice.requests,
        totalTokens: slice.totalTokens,
        costUsd: slice.costUsd
      })),
      byProvider: day.byProvider.map((slice) => ({
        providerId: slice.providerId,
        requests: slice.requests,
        totalTokens: slice.totalTokens,
        costUsd: slice.costUsd
      })),
      byRuntimeKind: day.byRuntimeKind.map((slice) => ({
        kind: slice.kind,
        requests: slice.requests,
        totalTokens: slice.totalTokens,
        costUsd: slice.costUsd
      }))
    })),
    byModel: summary.byModel.map((row) => ({
      modelKey: row.modelKey,
      modelId: row.modelId,
      providerId: row.providerId,
      runtimeKinds: row.runtimeKinds,
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      baseCostUsd: row.baseCostUsd,
      cacheSavingsUsd: row.cacheSavingsUsd,
      priced: row.priced
    })),
    byProvider: summary.byProvider.map((row) => ({
      providerId: row.providerId,
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      priced: row.priced,
      unpricedRequests: row.unpricedRequests
    })),
    byRuntimeKind: summary.byRuntimeKind.map((row) => ({
      kind: row.kind,
      sessions: row.sessions,
      requests: row.requests,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      priced: row.priced,
      unpricedRequests: row.unpricedRequests
    })),
    byRole: summary.byRole.map((row) => ({
      roleId: row.roleId,
      name: row.name,
      sessions: row.sessions,
      requests: row.requests,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      priced: true
    }))
  };
}

function toLegacyUsageResponse(summary: RuntimeAnalyticsSummary): Record<string, unknown> {
  const availableProviders = summary.availableProviders
    .map((provider) => provider.providerId)
    .sort((left, right) => left.localeCompare(right));
  const totals = mapLegacyTotals({
    sessions: summary.totals.sessions,
    requests: summary.totals.requests,
    inputTokens: summary.totals.inputTokens,
    outputTokens: summary.totals.outputTokens,
    cacheReadTokens: summary.totals.cacheReadTokens,
    cacheWriteTokens: summary.totals.cacheWriteTokens,
    totalTokens: summary.totals.totalTokens,
    costUsd: summary.totals.costUsd,
    cacheSavingsUsd: summary.totals.cacheSavingsUsd,
    unpricedRequests: summary.totals.unpricedRequests,
    succeeded: summary.totals.succeeded,
    failed: summary.totals.failed,
    cacheHitRate: summary.totals.cacheHitRate,
    uncachedInputTokens: summary.totals.uncachedInputTokens,
    reasoningTokens: summary.totals.reasoningTokens,
    baseCostUsd: summary.totals.baseCostUsd,
    pricedRequests: summary.totals.pricedRequests,
    running: summary.totals.running,
    failedRequests: summary.totals.failed,
    completedRequests: summary.totals.succeeded
  });
  const mapScopeCounter = (counter: {
    readonly sessions: number;
    readonly requests: number;
    readonly totalTokens: number;
    readonly costUsd: number;
  }): Record<string, unknown> =>
    mapLegacyTotals({
      sessions: counter.sessions,
      requests: counter.requests,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: counter.totalTokens,
      costUsd: counter.costUsd,
      cacheSavingsUsd: 0,
      unpricedRequests: 0,
      succeeded: counter.requests,
      failed: 0,
      cacheHitRate: null
    });

  const byModel = summary.byModel.map((row) => {
    const legacyTotals = mapLegacyTotals({
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      cacheSavingsUsd: row.cacheSavingsUsd,
      unpricedRequests: row.priced ? 0 : row.requests,
      succeeded: row.requests,
      failed: 0,
      cacheHitRate:
        row.inputTokens > 0 ? Math.min(1, row.cacheReadTokens / row.inputTokens) : null,
      baseCostUsd: row.baseCostUsd,
      pricedRequests: row.priced ? row.requests : 0
    });
    return {
      ...legacyTotals,
      ...row,
      key: row.modelId,
      label: row.modelId,
      model: row.modelId,
      provider: row.providerId,
      runtimeKind: row.runtimeKinds[0],
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.inputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      outputTokens: row.outputTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      cacheSavingsUsd: row.cacheSavingsUsd,
      unpricedRequests: row.priced ? 0 : row.requests,
      failedRequests: 0,
      completedRequests: row.requests,
      cacheHitRate:
        row.inputTokens > 0 ? Math.min(1, row.cacheReadTokens / row.inputTokens) : 0
    };
  });
  const byProvider = summary.byProvider.map((row) => {
    const legacyTotals = mapLegacyTotals({
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      cacheSavingsUsd: 0,
      unpricedRequests: row.unpricedRequests,
      succeeded: row.requests,
      failed: 0,
      cacheHitRate:
        row.inputTokens > 0 ? Math.min(1, row.cacheReadTokens / row.inputTokens) : null
    });
    return {
      ...legacyTotals,
      ...row,
      key: row.providerId,
      label: row.providerId,
      provider: row.providerId,
      unpricedRequests: row.unpricedRequests,
      failedRequests: 0,
      completedRequests: row.requests,
      cacheHitRate:
        row.inputTokens > 0 ? Math.min(1, row.cacheReadTokens / row.inputTokens) : 0
    };
  });
  const byRuntimeKind = summary.byRuntimeKind.map((row) => ({
    ...mapLegacyTotals({
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      cacheSavingsUsd: 0,
      unpricedRequests: row.unpricedRequests,
      succeeded: row.requests,
      failed: 0,
      cacheHitRate: null
    }),
    ...row,
    key: row.kind,
    label: row.kind,
    runtimeKind: row.kind,
    unpricedRequests: row.unpricedRequests,
    failedRequests: 0,
    completedRequests: row.requests
  }));
  const byRole = summary.byRole.map((row) => ({
    ...mapLegacyTotals({
      sessions: row.sessions,
      requests: row.requests,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: row.totalTokens,
      costUsd: row.costUsd,
      cacheSavingsUsd: 0,
      unpricedRequests: 0,
      succeeded: row.requests,
      failed: 0,
      cacheHitRate: null
    }),
    ...row,
    key: row.roleId,
    label: row.name,
    roleId: row.roleId,
    roleName: row.name,
    name: row.name,
    failedRequests: 0,
    completedRequests: row.requests
  }));
  const series = summary.series.map((day) => ({
    date: day.date,
    totals: mapLegacyTotals({
      sessions: day.sessions,
      requests: day.requests,
      inputTokens: day.inputTokens,
      outputTokens: day.outputTokens,
      cacheReadTokens: day.cacheReadTokens,
      cacheWriteTokens: day.cacheWriteTokens,
      totalTokens: day.totalTokens,
      costUsd: day.costUsd,
      cacheSavingsUsd: 0,
      unpricedRequests: 0,
      succeeded: day.requests,
      failed: 0,
      cacheHitRate:
        day.inputTokens > 0 ? Math.min(1, day.cacheReadTokens / day.inputTokens) : null
    }),
    byModel: Object.fromEntries(
      day.byModel.map((slice) => [
        slice.modelId,
        {
          requests: slice.requests,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          totalTokens: slice.totalTokens,
          costUsd: slice.costUsd
        }
      ])
    ),
    byProvider: day.byProvider,
    byRuntimeKind: day.byRuntimeKind,
    tokens: day.totalTokens,
    totalTokens: day.totalTokens,
    costUsd: day.costUsd
  }));

  return {
    computedAt: summary.computedAt,
    days: summary.days,
    scope: summary.scope,
    kind: summary.kind,
    provider: summary.providerFilter,
    stale: summary.stale,
    refreshing: summary.refreshing,
    totals,
    sourceTotals: {
      sidera: mapScopeCounter(summary.scopeTotals.sidera),
      local: mapScopeCounter(summary.scopeTotals.local)
    },
    series,
    byModel,
    byProvider,
    byRuntimeKind,
    byRole,
    availableProviders
  };
}

export function createRuntimesModule(options: RuntimesModuleOptions): RuntimesModule {
  const { runtimeEngine, runtimeHostEnv, oarVersionChecker } = options;
  const checkUpdateTimeoutMs = options.checkUpdateTimeoutMs ?? 4_500;
  const hostHomeDir = options.hostHomeDir ?? os.homedir();
  const dataDir = path.resolve(options.dataDir);
  const l4Dir = path.join(dataDir, 'l4');
  const settingsPath = path.join(l4Dir, 'runtime-settings.json');
  const shimsDir = path.join(l4Dir, 'bin-shims');
  const statusCache = new RuntimeStatusCache({
    filePath: path.join(l4Dir, 'runtime-status-cache.json')
  });

  const loadSettings = (): RuntimeSettingsState => {
    const raw = readJsonFile<Partial<RuntimeSettingsFile> | null>(settingsPath, null);
    const binaryPaths: Record<string, string> = {};
    if (raw && typeof raw === 'object' && raw.binaryPaths && typeof raw.binaryPaths === 'object') {
      for (const [runtimeId, value] of Object.entries(raw.binaryPaths)) {
        if (typeof value === 'string' && value.trim().length > 0) {
          binaryPaths[runtimeId] = value;
        }
      }
    }
    const preferences: Record<string, string> = {};
    if (raw && typeof raw === 'object' && raw.preferences && typeof raw.preferences === 'object') {
      for (const [kind, value] of Object.entries(raw.preferences)) {
        if (typeof value === 'string' && value.trim().length > 0) {
          preferences[kind] = value.trim();
        }
      }
    }
    return { version: 1, binaryPaths, preferences };
  };

  let settings = loadSettings();
  const probes = new Map<string, RuntimeProbeResult>();

  const cleanupLegacyBinShims = (): void => {
    try {
      const stat = fs.lstatSync(shimsDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      for (const entry of fs.readdirSync(shimsDir)) {
        if (entry === 'sidera') continue;
        try {
          fs.rmSync(path.join(shimsDir, entry), { recursive: true, force: true });
        } catch {
          // Best-effort legacy shim cleanup.
        }
      }
    } catch {
      // Legacy shim directory is optional and normally absent.
    }
  };

  const applyBinaryOverride = (descriptor: RuntimeDescriptor, binaryPath: string | null): void => {
    const engine = runtimeEngine as RuntimeEngine & {
      setBinaryOverride?: (runtimeId: string, value: string | null) => void;
    };
    if (typeof engine.setBinaryOverride === 'function') {
      engine.setBinaryOverride(descriptor.id, binaryPath);
    }
  };

  const saveSettings = (): void => {
    writeJsonAtomic0600(settingsPath, {
      version: 1,
      binaryPaths: settings.binaryPaths,
      preferences: settings.preferences
    });
  };

  cleanupLegacyBinShims();
  for (const [runtimeId, binaryPath] of Object.entries(settings.binaryPaths)) {
    const descriptor = runtimeEngine.getDescriptor(runtimeId);
    if (descriptor) {
      try {
        applyBinaryOverride(descriptor, binaryPath);
      } catch {
        // Keep booting even if a persisted override cannot be applied.
      }
    }
  }

  const getDescriptorOrThrow = (runtimeId: string): RuntimeDescriptor => {
    const descriptor = runtimeEngine.getDescriptor(runtimeId);
    if (!descriptor) {
      throw notFound(`Runtime not found: ${runtimeId}`, 'runtime_not_found');
    }
    return descriptor;
  };

  const refreshProbe = async (runtimeId: string): Promise<RuntimeProbeResult> => {
    const descriptor = getDescriptorOrThrow(runtimeId);
    const result = await runtimeEngine.probe(descriptor.id);
    probes.set(descriptor.id, result);
    return result;
  };

  const refreshAllProbes = async (): Promise<readonly RuntimeProbeResult[]> => {
    const results = await runtimeEngine.probeAll();
    for (const result of results) {
      probes.set(result.runtimeId, result);
    }
    return results;
  };

  const ensureProbes = async (): Promise<void> => {
    if (probes.size > 0) return;
    await refreshAllProbes();
  };

  const checkUpdateWithTimeout = async (
    runtimeId: string
  ): Promise<RuntimeUpdateInfo | null> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), checkUpdateTimeoutMs);
      });
      const updatePromise = Promise.resolve()
        .then(() => runtimeEngine.checkUpdate(runtimeId))
        .catch(() => null);
      return await Promise.race([updatePromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const listModelsWithTimeout = async (
    runtimeId: string,
    timeoutMs = 2500
  ): Promise<readonly RuntimeModelEntry[]> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const timeoutPromise = new Promise<readonly RuntimeModelEntry[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      });
      const modelsPromise = Promise.resolve()
        .then(() => runtimeEngine.listModels(runtimeId))
        .catch(() => [] as readonly RuntimeModelEntry[]);
      return await Promise.race([modelsPromise, timeoutPromise]);
    } catch {
      return [];
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  const readCodexCachedModels = (): RuntimeModelWithDefault[] => {
    const codexDir = path.join(hostHomeDir, '.codex');
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(codexDir, 'models_cache.json'), 'utf8'));
    } catch {
      return [];
    }
    const rawModels = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).models
        : undefined;
    if (!Array.isArray(rawModels)) return [];
    let defaultSlug: string | null = null;
    try {
      const configToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
      const match = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(configToml);
      if (match?.[1] && match[1].trim().length > 0) defaultSlug = match[1].trim();
    } catch {
      // Missing/unreadable config.toml falls back to the first cached model.
    }
    const models: RuntimeModelWithDefault[] = [];
    rawModels.forEach((rawEntry, index) => {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return;
      const entry = rawEntry as Record<string, unknown>;
      const slug = typeof entry.slug === 'string' ? entry.slug.trim() : '';
      if (!slug) return;
      const displayName =
        typeof entry.display_name === 'string' && entry.display_name.trim().length > 0
          ? entry.display_name.trim()
          : slug;
      const rawLevels = Array.isArray(entry.supported_reasoning_levels)
        ? entry.supported_reasoning_levels
        : [];
      const effortLevels = rawLevels
        .map((level) => {
          if (typeof level === 'string') return level;
          if (level && typeof level === 'object' && !Array.isArray(level)) {
            const effort = (level as Record<string, unknown>).effort;
            return typeof effort === 'string' ? effort : undefined;
          }
          return undefined;
        })
        .filter((level): level is string => typeof level === 'string' && level.length > 0);
      models.push({
        id: slug,
        label: displayName,
        effortLevels,
        isDefault: defaultSlug ? slug === defaultSlug : index === 0
      });
    });
    return models;
  };

  const resolveRuntimeModels = async (
    runtimeId: string
  ): Promise<RuntimeModelWithDefault[]> => {
    let models: RuntimeModelWithDefault[] = [...(await listModelsWithTimeout(runtimeId))];
    if (runtimeId === 'antigravity' && models.length === 0) {
      models = [{ ...ANTIGRAVITY_FALLBACK_MODEL }];
    }
    if (runtimeId === 'codex' && models.length === 0) {
      models = readCodexCachedModels();
    }
    return models;
  };

  const overviewEntry = (descriptor: RuntimeDescriptor): RuntimeOverviewEntry => {
    const probe = probes.get(descriptor.id) ?? null;
    const binaryPath = settings.binaryPaths[descriptor.id] ?? null;
    const health = evaluateRuntimeHealth({ descriptor, probe, binaryPath });
    return {
      id: descriptor.id,
      descriptor,
      probe,
      binaryPath,
      healthy: health.healthy,
      issueReason: health.issueReason
    };
  };

  const overviewEntries = (): readonly RuntimeOverviewEntry[] =>
    runtimeEngine.listDescriptors().map(overviewEntry);

  const effectivePreferences = (): Record<string, string> => {
    const preferences: Record<string, string> = {};
    for (const descriptor of runtimeEngine.listDescriptors()) {
      preferences[descriptor.id] = settings.preferences[descriptor.id] ?? descriptor.id;
    }
    for (const [kind, runtimeId] of Object.entries(settings.preferences)) {
      if (!Object.hasOwn(preferences, kind)) preferences[kind] = runtimeId;
    }
    return preferences;
  };

  const buildUiInstalls = (): readonly UiRuntimeInstall[] => {
    const entries = overviewEntries();
    const configured = entries.filter(
      (entry) => entry.probe?.installed === true || entry.binaryPath !== null
    );
    return configured.map(buildUiRuntimeInstall);
  };

  const validateExecutablePath = (raw: string): string => {
    if (raw.includes('\0')) throw badRequest('binaryPath must not contain NUL bytes');
    const target = path.resolve(raw.trim());
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      throw badRequest(`Binary path does not exist: ${target}`, 'binary_not_found');
    }
    if (!stat.isFile()) {
      throw badRequest('Binary path must point to a regular file', 'binary_not_file');
    }
    try {
      fs.accessSync(target, fs.constants.X_OK);
    } catch {
      throw badRequest('Binary path is not executable', 'binary_not_executable');
    }
    return target;
  };

  const toUpdaterInstallation = (entry: RuntimeOverviewEntry): RuntimeInstallation => ({
    runtimeId: entry.id,
    kind: entry.id,
    version: entry.probe?.version || '0.0.0',
    executablePath:
      entry.binaryPath ||
      entry.probe?.binaryPath ||
      entry.descriptor.binaryNames?.[0] ||
      entry.id,
    registeredAt: '1970-01-01T00:00:00.000Z'
  });

  const hostPort: V2UpdaterHostPort = {
    async listInstallations(): Promise<readonly RuntimeInstallation[]> {
      await ensureProbes();
      return overviewEntries()
        .filter((entry) => entry.probe?.installed === true || entry.binaryPath !== null)
        .map(toUpdaterInstallation);
    },
    async describeInstallation(runtimeId: string): Promise<RuntimeInstallation> {
      await ensureProbes();
      const descriptor = getDescriptorOrThrow(runtimeId);
      return toUpdaterInstallation(overviewEntry(descriptor));
    },
    async checkUpdate(runtimeId: string) {
      const engine = runtimeEngine as RuntimeEngine & {
        checkUpdate?: (id: string) => Promise<RuntimeUpdateInfo | null>;
      };
      if (typeof engine.checkUpdate !== 'function') return null;
      return checkUpdateWithTimeout(runtimeId);
    },
    async upgrade(runtimeId, upgradeOptions) {
      const engine = runtimeEngine as RuntimeEngine & {
        upgrade?: (
          id: string,
          opts?: { readonly signal?: AbortSignal }
        ) => Promise<{
          readonly runtimeId?: string;
          readonly kind: 'upgraded' | 'up_to_date' | 'failed' | 'unsupported';
          readonly previousVersion?: string;
          readonly installedVersion?: string;
          readonly reason?: string;
          readonly output?: string;
        }>;
      };
      if (typeof engine.upgrade !== 'function') {
        return { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
      }
      const result = await engine.upgrade(
        runtimeId,
        upgradeOptions?.signal ? { signal: upgradeOptions.signal } : {}
      );
      return result ?? { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
    },
    async refreshProbe(runtimeId: string): Promise<void> {
      try {
        await refreshProbe(runtimeId);
      } catch {
        // Best-effort probe refresh after upgrade.
      }
    },
    ...(options.isRuntimeBusy !== undefined
      ? {
          async isRuntimeBusy(runtimeId: string): Promise<boolean> {
            return Boolean(await options.isRuntimeBusy?.(runtimeId));
          }
        }
      : {})
  };

  const runtimeUpdater = createHostRuntimeUpdater({
    host: hostPort,
    jobStorePath: path.join(l4Dir, 'runtime-update-jobs.json'),
    onJobChanged: () => {
      options.uiEvents?.publish('runtimes.updates_changed', {});
    }
  });

  const usageAnalytics: RuntimeUsageAnalytics = createRuntimeUsageAnalyticsService({
    dataDir,
    ...(options.sideraUsageReader !== undefined
      ? { sideraUsageReader: options.sideraUsageReader }
      : {}),
    ...(options.hostUsageScanner !== undefined
      ? { hostUsageScanner: options.hostUsageScanner }
      : {}),
    ...(options.hostHomeDir !== undefined ? { hostHomeDir: options.hostHomeDir } : {}),
    nativeHistoricalUsage:
      options.hostUsageScanner !== undefined
        ? { enabled: false }
        : {
            enabled: true,
            ...(options.hostHomeDir !== undefined ? { homeDir: options.hostHomeDir } : {})
          },
    ...(options.usageCacheTtlMs !== undefined
      ? { usageCacheTtlMs: options.usageCacheTtlMs }
      : {}),
    onUpdated: (computedAt) => {
      options.uiEvents?.publish('runtimes.usage_updated', { computedAt });
    }
  });

  const fetchAuthNativeStatus = async (
    runtimeId: string,
    executablePath: string,
    version: string
  ): Promise<RuntimeNativeStatus> => {
    const [auth, models] = await Promise.all([
      runtimeEngine.authStatus(runtimeId),
      resolveRuntimeModels(runtimeId)
    ]);
    const configuredProviders = (
      auth as { readonly configuredProviders?: readonly RuntimeConfiguredProvider[] }
    ).configuredProviders;
    return {
      runtimeId,
      executablePath,
      executableVersion: version,
      checkedAt: new Date().toISOString(),
      models: models.map((model) => ({ ...model })),
      auth: {
        status: auth.authenticated ? 'present' : 'missing',
        ...(auth.method !== undefined ? { method: auth.method } : {}),
        ...(auth.accountLabel !== undefined ? { accountLabel: auth.accountLabel } : {}),
        ...(auth.detail !== undefined ? { detail: auth.detail } : {}),
        ...(Array.isArray(configuredProviders) ? { configuredProviders } : {})
      }
    };
  };

  return {
    name: 'runtimes',

    dispose(): void {
      void runtimeUpdater.close();
      void statusCache.close();
      void usageAnalytics.close();
    },

    register(app: FastifyInstance): void {
      app.get('/api/runtime-brands', async () => wrapUiData(listRuntimeBrands()));

      app.get('/api/runtimes', async (request) => {
        await ensureProbes();
        if (isUiClientRequest(request)) {
          return {
            ok: true,
            data: buildUiInstalls(),
            preferences: effectivePreferences(),
            runtimes: overviewEntries()
          };
        }
        return { runtimes: overviewEntries() };
      });

      app.post('/api/runtimes', async (request) => {
        const body = asRecord(request.body);
        if (typeof body.kind !== 'string' || body.kind.trim().length === 0) {
          throw badRequest('kind must be a non-empty string');
        }
        const descriptor = getDescriptorOrThrow(body.kind.trim());
        if (typeof body.executablePath !== 'string' || body.executablePath.trim().length === 0) {
          throw badRequest('executablePath must be a non-empty string');
        }
        const target = validateExecutablePath(body.executablePath.trim());
        applyBinaryOverride(descriptor, target);
        settings = {
          ...settings,
          binaryPaths: { ...settings.binaryPaths, [descriptor.id]: target }
        };
        saveSettings();
        await refreshProbe(descriptor.id);
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData(buildUiRuntimeInstall(overviewEntry(descriptor)));
      });

      app.post('/api/runtimes/sync', async () => {
        await refreshAllProbes();
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData({ synced: true, count: buildUiInstalls().length });
      });

      app.put('/api/runtimes/preferences/:kind', async (request) => {
        const params = (request.params ?? {}) as { kind?: string };
        const kind = typeof params.kind === 'string' ? params.kind.trim() : '';
        if (kind.length === 0) throw badRequest('kind is required');
        getDescriptorOrThrow(kind);
        const body = asRecord(request.body);
        if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
          throw badRequest('runtimeId must be a non-empty string');
        }
        const runtimeId = body.runtimeId.trim();
        getDescriptorOrThrow(runtimeId);
        settings = {
          ...settings,
          preferences: { ...settings.preferences, [kind]: runtimeId }
        };
        saveSettings();
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return wrapUiData({ kind, runtimeId });
      });

      app.get('/api/runtimes/updates', async (request) => {
        const query = optionalRecord(request.query, 'Query parameters');
        let refresh = false;
        if (query.refresh !== undefined && query.refresh !== null && query.refresh !== '') {
          if (
            query.refresh === '1' ||
            query.refresh === 'true' ||
            query.refresh === 1 ||
            query.refresh === true
          ) {
            refresh = true;
          } else if (
            query.refresh === '0' ||
            query.refresh === 'false' ||
            query.refresh === 0 ||
            query.refresh === false
          ) {
            refresh = false;
          } else {
            throw badRequest('refresh must be 0 or 1');
          }
        }
        await ensureProbes();
        const result = await runtimeUpdater.checkAll({ refresh });
        const items: Record<string, UiUpdateItem> = {};
        for (const [runtimeId, info] of Object.entries(result.items)) {
          items[runtimeId] = {
            runtimeId: info.runtimeId,
            kind: info.kind,
            status: info.status,
            installedVersion: info.installedVersion,
            latestVersion: info.latestVersion ?? '',
            updateAvailable: info.updateAvailable,
            canOneClickUpdate: info.canOneClickUpdate,
            strategyLabel: info.strategyLabel,
            displayCommand: info.displayCommand ?? '',
            checkedAt: info.checkedAt,
            reason: info.reason ?? ''
          };
        }
        const jobs: Record<string, UiUpdateJob> = {};
        for (const job of listUniqueJobSnapshots(runtimeUpdater)) {
          jobs[job.jobId] = toUiUpdateJob(job);
        }
        return wrapUiData({ items, jobs });
      });

      app.post('/api/runtimes/updates/batch', async (request) => {
        const body = asRecord(request.body);
        let runtimeIds: string[] | undefined;
        if (body.runtimeIds !== undefined && body.runtimeIds !== null) {
          if (!Array.isArray(body.runtimeIds)) {
            throw badRequest('runtimeIds must be an array of runtime IDs');
          }
          const seen = new Set<string>();
          const requested: string[] = [];
          for (const entry of body.runtimeIds) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('runtimeIds entries must be non-empty strings');
            }
            const id = entry.trim();
            if (seen.has(id)) continue;
            seen.add(id);
            getDescriptorOrThrow(id);
            requested.push(id);
          }
          runtimeIds = requested;
        }
        const result = await runtimeUpdater.startBatchUpdates?.({
          ...(runtimeIds !== undefined ? { runtimeIds } : {}),
          ...(body.force === true ? { force: true } : {})
        });
        return wrapUiData({ jobs: (result?.jobs ?? []).map(toUiUpdateJob) });
      });

      app.post('/api/runtimes/:runtimeId/update', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        const body = optionalRecord(request.body);
        const result = await runtimeUpdater.startBatchUpdates?.({
          runtimeIds: [runtimeId],
          ...(body.force === true ? { force: true } : {})
        });
        const job = result?.jobs[0];
        if (!job) {
          throw badRequest('无法创建更新任务');
        }
        return wrapUiData(toUiUpdateJob(job));
      });

      app.get('/api/runtimes/usage', async (request) => {
        const query = parseUsageAnalyticsQuery(request.query);
        const analytics = await usageAnalytics.getSummary(query);
        if (!isUiClientRequest(request)) return toLegacyUsageResponse(analytics);
        return wrapUiData(toUiUsageResponse(analytics));
      });

      app.get('/api/runtimes/update-jobs', async () => ({
        jobs: listUniqueJobSnapshots(runtimeUpdater).map(toCompatUpdateJob)
      }));

      app.post('/api/runtimes/update-jobs', async (request) => {
        const body = optionalRecord(request.body);
        let runtimeIds: string[];
        if (body.runtimeIds !== undefined && body.runtimeIds !== null) {
          if (!Array.isArray(body.runtimeIds)) {
            throw badRequest('runtimeIds must be an array of runtime IDs');
          }
          const seen = new Set<string>();
          const requested: string[] = [];
          for (const entry of body.runtimeIds) {
            if (typeof entry !== 'string' || entry.trim().length === 0) {
              throw badRequest('runtimeIds entries must be non-empty strings');
            }
            const id = entry.trim();
            if (seen.has(id)) continue;
            seen.add(id);
            requested.push(id);
          }
          for (const id of requested) {
            getDescriptorOrThrow(id);
          }
          runtimeIds = requested;
        } else {
          await ensureProbes();
          runtimeIds = runtimeEngine
            .listDescriptors()
            .filter((descriptor) => probes.get(descriptor.id)?.installed === true)
            .map((descriptor) => descriptor.id);
        }
        if (runtimeIds.length === 0) {
          return { jobs: [] };
        }
        const result = await runtimeUpdater.startBatchUpdates?.({ runtimeIds });
        return { jobs: (result?.jobs ?? []).map(toCompatUpdateJob) };
      });

      app.post('/api/runtimes/probe', async (request) => {
        const body = optionalRecord(request.body);
        if (body.runtimeId !== undefined) {
          if (typeof body.runtimeId !== 'string' || body.runtimeId.trim().length === 0) {
            throw badRequest('runtimeId must be a non-empty string');
          }
          const runtimeId = body.runtimeId.trim();
          getDescriptorOrThrow(runtimeId);
          const probe = await refreshProbe(runtimeId);
          return { probes: [probe], runtimes: overviewEntries() };
        }
        const fresh = await refreshAllProbes();
        return { probes: fresh, runtimes: overviewEntries() };
      });

      app.put('/api/runtimes/:runtimeId/binary-path', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        const descriptor = getDescriptorOrThrow(runtimeId);
        const body = asRecord(request.body);
        if (!Object.hasOwn(body, 'binaryPath')) {
          throw badRequest('binaryPath is required (string or null)');
        }
        const raw = body.binaryPath;
        if (raw !== null && typeof raw !== 'string') {
          throw badRequest('binaryPath must be a string or null');
        }
        let target: string | null = null;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          if (raw.includes('\0')) throw badRequest('binaryPath must not contain NUL bytes');
          target = path.resolve(raw.trim());
          let stat: fs.Stats;
          try {
            stat = fs.statSync(target);
          } catch {
            throw badRequest(`Binary path does not exist: ${target}`, 'binary_not_found');
          }
          if (!stat.isFile()) {
            throw badRequest('Binary path must point to a regular file', 'binary_not_file');
          }
          try {
            fs.accessSync(target, fs.constants.X_OK);
          } catch {
            throw badRequest('Binary path is not executable', 'binary_not_executable');
          }
        }

        applyBinaryOverride(descriptor, target);
        const nextBinaryPaths = { ...settings.binaryPaths };
        if (target !== null) {
          nextBinaryPaths[runtimeId] = target;
        } else {
          delete nextBinaryPaths[runtimeId];
        }
        settings = { ...settings, binaryPaths: nextBinaryPaths };
        saveSettings();
        const probe = await refreshProbe(runtimeId);
        options.uiEvents?.publish('catalog.changed', { resource: 'runtimes' });
        return {
          id: descriptor.id,
          descriptor,
          probe,
          binaryPath: target
        };
      });

      app.get('/api/runtimes/:runtimeId/auth-status', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        const descriptor = getDescriptorOrThrow(runtimeId);
        const entry = overviewEntry(descriptor);
        const executablePath =
          entry.binaryPath ||
          entry.probe?.binaryPath ||
          descriptor.binaryNames?.[0] ||
          descriptor.id;
        const version = entry.probe?.version || '0.0.0';
        const query = optionalRecord(request.query, 'Query parameters');
        const refresh =
          query.refresh === '1' || query.refresh === 'true' || query.refresh === true;
        const cached = await statusCache.get(
          { runtimeId, executablePath, version, ...(refresh ? { refresh: true } : {}) },
          () => fetchAuthNativeStatus(runtimeId, executablePath, version)
        );
        const status = cached.status;
        const auth = status.auth ?? { status: 'missing' as const };
        const configuredProviders = Array.isArray(auth.configuredProviders)
          ? auth.configuredProviders
          : [];
        const configured = configuredProviders.filter((provider) => provider.configured);
        const providerId =
          configuredProviders.length > 0
            ? configured.map((provider) => provider.providerId).join(', ')
            : inferProviderId(runtimeId);
        const connectionCount =
          configuredProviders.length > 0
            ? configured.length
            : auth.status === 'present'
              ? 1
              : 0;
        return wrapUiData({
          runtimeId,
          checkedAt: status.checkedAt,
          auth: {
            providerId,
            status: auth.status,
            connectionCount,
            ...(auth.method !== undefined ? { method: auth.method } : {}),
            ...(auth.accountLabel !== undefined ? { accountLabel: auth.accountLabel } : {}),
            ...(configuredProviders.length > 0 ? { configuredProviders } : {})
          },
          models: status.models.map((model, index) => {
            const raw = model as unknown as Record<string, unknown>;
            const effortLevels = Array.isArray(raw.effortLevels)
              ? raw.effortLevels.filter((entry): entry is string => typeof entry === 'string')
              : [];
            const supportedEfforts = Array.isArray(raw.supportedEfforts)
              ? raw.supportedEfforts.filter((entry): entry is string => typeof entry === 'string')
              : effortLevels.length > 0
                ? effortLevels
                : ['low', 'medium', 'high'];
            const modelProviderId =
              typeof raw.providerId === 'string' && raw.providerId.trim().length > 0
                ? raw.providerId
                : typeof raw.provider === 'string' && raw.provider.trim().length > 0
                  ? raw.provider
                  : inferProviderId(runtimeId);
            return {
              providerId: modelProviderId,
              ...(typeof raw.providerLabel === 'string'
                ? { providerLabel: raw.providerLabel }
                : {}),
              modelId: model.id,
              ...(typeof raw.resolvedId === 'string' ? { resolvedId: raw.resolvedId } : {}),
              displayName: model.label || model.id,
              isDefault:
                typeof raw.isDefault === 'boolean' ? raw.isDefault : index === 0,
              efforts: supportedEfforts,
              effortLevels: supportedEfforts
            };
          })
        });
      });

      app.get('/api/runtimes/:runtimeId/auth', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        return runtimeEngine.authStatus(runtimeId);
      });

      app.get('/api/runtimes/:runtimeId/models', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        const models = await resolveRuntimeModels(runtimeId);
        return { runtimeId, models };
      });

      app.get('/api/runtimes/:runtimeId/usage', async (request) => {
        const params = (request.params ?? {}) as { runtimeId?: string };
        const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId.trim() : '';
        if (runtimeId.length === 0) throw badRequest('runtimeId is required');
        getDescriptorOrThrow(runtimeId);
        return runtimeEngine.accountUsage(runtimeId);
      });

      app.post('/api/runtimes/check-updates', async () => {
        await ensureProbes();
        const descriptors = runtimeEngine.listDescriptors();
        const installed = descriptors.filter(
          (descriptor) => probes.get(descriptor.id)?.installed === true
        );
        const [oarDriver, runtimeUpdates] = await Promise.all([
          oarVersionChecker.check(),
          Promise.all(
            installed.map(async (descriptor) => {
              const info = await checkUpdateWithTimeout(descriptor.id);
              return [descriptor.id, info] as const;
            })
          )
        ]);
        const runtimes: Record<string, RuntimeUpdateInfo | null> = {};
        for (const [runtimeId, info] of runtimeUpdates) {
          runtimes[runtimeId] = info;
        }
        return {
          checkedAt: new Date().toISOString(),
          oarDriver,
          runtimes
        };
      });
    }
  };
}

import path from 'node:path';

import type { FastifyInstance } from 'fastify';

import type { CatalogModule } from '@sidera/catalog';

import type { LoginHostLauncher } from '../login-host.js';
import { RuntimeStatusCache } from '../runtime-status-cache.js';
import { createHostRuntimeUpdater, type RuntimeUpdater } from '../runtime-updater.js';
import type {
  RuntimeAnalyticsDays,
  RuntimeAnalyticsScope,
  RuntimeUsageAnalytics
} from '../runtime-usage-analytics/index.js';

import {
  OarNativeStatusService,
  RuntimeModuleError,
  isOarRuntimeKind,
  listRuntimeBrandIcons,
  type ModelSelection,
  type RuntimeAuthSource,
  type RuntimeInstallation,
  type RuntimeModule,
  type RuntimeNativeStatus,
  type RuntimePermissionRule
} from '@sidera/runtime';

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RuntimeModuleError('runtime_unavailable', 'Request body must be a JSON object.', 'invalid_request');
  }
  return body as Record<string, unknown>;
}

function loginEligible(status: RuntimeNativeStatus): boolean {
  if (status.login === undefined) return false;
  const auth = status.auth?.status;
  if (auth === 'absent' || auth === 'invalid') return true;
  // A supported adapter with no local store yet omits provider-scoped auth
  // when no provider was requested. That is an initialization state, not an
  // unknown account; unknown/unreadable stores still never launch.
  return (
    status.nativeStore?.status === 'missing' &&
    (auth === undefined || auth === 'unknown')
  );
}

function assertKeys(body: Record<string, unknown>): void {
  for (const key of Object.keys(body)) {
    if (key !== 'executablePath' && key !== 'kind') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
}

export interface RuntimeUsageLinkedRole {
  readonly roleId: string;
  readonly name: string;
  readonly boundToRuntime: boolean;
  readonly runtimeId?: string;
  readonly runtimeVersion?: string;
  readonly authSource?: RuntimeAuthSource;
  readonly model?: ModelSelection;
  readonly executions: number;
  readonly activeExecutions: number;
  readonly totalTokens: number;
  readonly tokenShare: number | null;
  readonly lastUsedAt?: string;
}

const ALLOWED_USAGE_DAYS = new Set([7, 30, 90]);

function parseUsageDaysQuery(query: unknown): number {
  if (query === undefined || query === null) return 30;
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Invalid query parameters.',
      'invalid_request'
    );
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'days') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Query contains unknown parameter '${key}'.`,
        'invalid_request'
      );
    }
  }
  const rawDays = record.days;
  if (rawDays === undefined) return 30;
  if (typeof rawDays === 'number') {
    if (Number.isInteger(rawDays) && ALLOWED_USAGE_DAYS.has(rawDays)) return rawDays;
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'days' must be one of 7, 30, or 90.",
      'invalid_request'
    );
  }
  if (typeof rawDays === 'string' && /^(?:7|30|90)$/.test(rawDays)) {
    return Number(rawDays);
  }
  throw new RuntimeModuleError(
    'runtime_unavailable',
    "'days' must be one of 7, 30, or 90.",
    'invalid_request'
  );
}

function parseRefreshQuery(value: unknown): boolean {
  if (value === undefined) return false;
  if (value === '1' || value === 'true' || value === true) return true;
  if (value === '0' || value === 'false' || value === false) return false;
  throw new RuntimeModuleError(
    'runtime_unavailable',
    "'refresh' must be 1, 0, true, or false.",
    'invalid_request'
  );
}

function parseUpdatesRefreshQuery(query: unknown): boolean {
  if (query === undefined || query === null) return false;
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Invalid query parameters.',
      'invalid_request'
    );
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'refresh') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Query contains unknown parameter '${key}'.`,
        'invalid_request'
      );
    }
  }
  return parseRefreshQuery(record.refresh);
}

function parseUpdateApplyBody(rawBody: unknown): { readonly force?: boolean } {
  const body = rawBody === undefined ? {} : bodyObject(rawBody);
  for (const key of Object.keys(body)) {
    if (key !== 'force') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'force' must be a boolean.",
      'invalid_request'
    );
  }
  return body.force === undefined ? {} : { force: body.force };
}

function parseBatchUpdateBody(rawBody: unknown): {
  readonly runtimeIds?: readonly string[];
  readonly force?: boolean;
} {
  const body = rawBody === undefined ? {} : bodyObject(rawBody);
  for (const key of Object.keys(body)) {
    if (key !== 'runtimeIds' && key !== 'force') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
  }
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      "'force' must be a boolean.",
      'invalid_request'
    );
  }
  let runtimeIds: string[] | undefined;
  if (body.runtimeIds !== undefined) {
    if (!Array.isArray(body.runtimeIds)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeIds' must be an array of runtime IDs.",
        'invalid_request'
      );
    }
    runtimeIds = [];
    for (const item of body.runtimeIds) {
      if (typeof item !== 'string' || item.trim() === '') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          "Each entry in 'runtimeIds' must be a non-empty string.",
          'invalid_request'
        );
      }
      runtimeIds.push(item.trim());
    }
  }
  return {
    ...(runtimeIds === undefined ? {} : { runtimeIds }),
    ...(body.force === undefined ? {} : { force: body.force })
  };
}

const ALLOWED_ANALYTICS_SCOPES = new Set<RuntimeAnalyticsScope>(['all', 'sidera', 'local']);

function parseAnalyticsQuery(query: unknown): {
  readonly days: RuntimeAnalyticsDays;
  readonly scope: RuntimeAnalyticsScope;
  readonly kind: 'all' | string;
  readonly provider: string | null;
  readonly refresh: boolean;
} {
  if (query === undefined || query === null) {
    return { days: 30, scope: 'all', kind: 'all', provider: null, refresh: false };
  }
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Invalid query parameters.',
      'invalid_request'
    );
  }
  const record = query as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key !== 'days' &&
      key !== 'scope' &&
      key !== 'kind' &&
      key !== 'provider' &&
      key !== 'refresh'
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Query contains unknown parameter '${key}'.`,
        'invalid_request'
      );
    }
  }

  const rawDays = record.days;
  let days: RuntimeAnalyticsDays = 30;
  if (rawDays !== undefined) {
    if (typeof rawDays === 'number' && ALLOWED_USAGE_DAYS.has(rawDays)) {
      days = rawDays as RuntimeAnalyticsDays;
    } else if (typeof rawDays === 'string' && /^(?:7|30|90)$/.test(rawDays)) {
      days = Number(rawDays) as RuntimeAnalyticsDays;
    } else {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'days' must be one of 7, 30, or 90.",
        'invalid_request'
      );
    }
  }

  let scope: RuntimeAnalyticsScope = 'all';
  if (record.scope !== undefined) {
    if (
      typeof record.scope === 'string' &&
      ALLOWED_ANALYTICS_SCOPES.has(record.scope as RuntimeAnalyticsScope)
    ) {
      scope = record.scope as RuntimeAnalyticsScope;
    } else {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'scope' must be one of all, sidera, or local.",
        'invalid_request'
      );
    }
  }

  let kind: 'all' | string = 'all';
  if (record.kind !== undefined) {
    if (typeof record.kind !== 'string' || record.kind.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'kind' must be 'all' or a supported runtime kind.",
        'invalid_request'
      );
    }
    const trimmed = record.kind.trim();
    if (trimmed !== 'all' && !isOarRuntimeKind(trimmed)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${trimmed}' is not supported by this build.`,
        'invalid_request'
      );
    }
    kind = trimmed;
  }

  let provider: string | null = null;
  if (record.provider !== undefined) {
    if (typeof record.provider !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'provider' must be a string.",
        'invalid_request'
      );
    }
    const normalized = record.provider.trim().toLowerCase();
    provider = normalized === '' || normalized === 'all' ? null : normalized;
  }

  const refresh = parseRefreshQuery(record.refresh);
  return { days, scope, kind, provider, refresh };
}

export interface RegisterRuntimeRoutesOptions {
  readonly onRuntimesMutated?: (targets: readonly RuntimeInstallation[]) => void;
  readonly runtimeUpdater?: RuntimeUpdater;
  readonly runtimeUsageAnalytics?: RuntimeUsageAnalytics;
  readonly dataDir?: string;
  readonly cacheFilePath?: string;
  readonly statusStaleAfterMs?: number;
  readonly statusRefreshIntervalMs?: number;
  readonly statusWarmupDelayMs?: number;
  readonly enableBackgroundRefresh?: boolean;
  readonly onStatusUpdated?: (status: RuntimeNativeStatus) => void;
  readonly now?: () => number;
}

function resolveStatusCacheFilePath(
  runtime: RuntimeModule,
  options?: RegisterRuntimeRoutesOptions
): string | undefined {
  if (options?.cacheFilePath !== undefined) return options.cacheFilePath;
  if (options?.dataDir !== undefined) {
    return path.join(options.dataDir, 'runtime-auth-status-cache.json');
  }
  const nativeStatus = runtime.nativeStatus;
  if (!(nativeStatus instanceof OarNativeStatusService)) return undefined;
  const dataRoot = nativeStatus.dataRoot;
  const baseDir = path.basename(dataRoot) === 'runtime' ? path.dirname(dataRoot) : dataRoot;
  return path.join(baseDir, 'runtime-auth-status-cache.json');
}

export function registerRuntimeRoutes(
  app: FastifyInstance,
  runtime: RuntimeModule,
  loginHost: LoginHostLauncher,
  catalog?: CatalogModule,
  options?: RegisterRuntimeRoutesOptions
): void {
  const statusCacheFilePath = resolveStatusCacheFilePath(runtime, options);
  const statusCache = new RuntimeStatusCache({
    ...(statusCacheFilePath === undefined ? {} : { filePath: statusCacheFilePath }),
    ...(options?.statusStaleAfterMs === undefined ? {} : { staleAfterMs: options.statusStaleAfterMs }),
    ...(options?.now === undefined ? {} : { now: options.now }),
    ...(options?.onStatusUpdated === undefined ? {} : { onUpdated: options.onStatusUpdated })
  });
  app.addHook('preClose', async () => {
    statusCache.beginClose();
  });
  app.addHook('onClose', async () => {
    await statusCache.close();
  });
  const enableBackgroundRefresh =
    options?.enableBackgroundRefresh ??
    (process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test');
  if (
    enableBackgroundRefresh &&
    runtime.availability?.installations === 'available' &&
    runtime.availability?.nativeStatus === 'available' &&
    typeof runtime.nativeStatus?.inspect === 'function'
  ) {
    statusCache.startBackgroundRefresh({
      ...(options?.statusWarmupDelayMs === undefined
        ? {}
        : { warmupDelayMs: options.statusWarmupDelayMs }),
      ...(options?.statusRefreshIntervalMs === undefined
        ? {}
        : { intervalMs: options.statusRefreshIntervalMs }),
      listTargets: () => runtime.installations.list(),
      fetcher: (runtimeId, refresh) =>
        runtime.nativeStatus.inspect({
          runtimeId,
          ...(refresh ? { refresh: true } : {})
        })
    });
  }

  const runtimeUpdater =
    options?.runtimeUpdater ??
    createHostRuntimeUpdater({
      runtime,
      ...(catalog === undefined ? {} : { catalog })
    });

  app.get('/api/runtimes', async () => {
    const [installations, preferences] = await Promise.all([
      runtime.installations.list(),
      runtime.installations.getPreferences()
    ]);
    return {
      data: installations,
      preferences
    };
  });

  // Companion read-only discovery route. It accepts no caller-supplied search
  // path or executable, does not probe versions, and never registers anything.
  app.get('/api/runtime-discovery', async () => ({
    data: await runtime.discovery.discover()
  }));

  app.get('/api/runtime-brands', async () => ({
    data: listRuntimeBrandIcons()
  }));

  app.post('/api/runtimes/sync', async (request) => {
    const body = request.body === undefined ? {} : bodyObject(request.body);
    for (const key of Object.keys(body)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Request contains unknown field '${key}'.`,
        'invalid_request'
      );
    }
    const result = await runtime.installations.syncDiscovered();
    for (const item of result.installations) {
      statusCache.invalidate(item.runtimeId);
    }
    const preferences = await runtime.installations.getPreferences();
    options?.onRuntimesMutated?.(result.installations);
    return {
      data: {
        installations: result.installations,
        preferences,
        discoveryStatus: result.discoveryStatus,
        warnings: result.warnings,
        syncedAt: result.syncedAt
      }
    };
  });

  app.put('/api/runtimes/preferences/:kind', async (request) => {
    const rawKind = (request.params as { kind?: string }).kind;
    if (typeof rawKind !== 'string' || rawKind.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime kind is required.',
        'invalid_request'
      );
    }
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (key !== 'runtimeId') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (typeof body.runtimeId !== 'string' || body.runtimeId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_request'
      );
    }
    const kind = rawKind.trim();
    const runtimeId = body.runtimeId.trim();
    await runtime.installations.setPreferred(kind, runtimeId);
    return {
      data: {
        kind,
        runtimeId
      }
    };
  });

  app.get('/api/runtimes/usage', async (request) => {
    const query = parseAnalyticsQuery(request.query);
    if (options?.runtimeUsageAnalytics === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Runtime usage analytics service is unavailable.',
        'not_implemented'
      );
    }
    return {
      data: await options.runtimeUsageAnalytics.getSummary(query)
    };
  });

  app.get('/api/runtimes/updates', async (request) => {
    const refresh = parseUpdatesRefreshQuery(request.query);
    const result = await runtimeUpdater.checkAll({ refresh });
    const jobs = result.jobs ?? runtimeUpdater.getJobsSnapshot?.() ?? {};
    return {
      data: {
        ...result,
        jobs
      }
    };
  });

  app.post('/api/runtimes/updates/batch', async (request) => {
    const body = parseBatchUpdateBody(request.body);
    if (runtimeUpdater.startBatchUpdates === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Batch runtime updates are not supported by the configured updater.',
        'not_implemented'
      );
    }
    return {
      data: await runtimeUpdater.startBatchUpdates(body)
    };
  });

  app.get('/api/runtimes/:runtimeId/update', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime id is required.',
        'invalid_request'
      );
    }
    const refresh = parseUpdatesRefreshQuery(request.query);
    return {
      data: await runtimeUpdater.checkOne(runtimeId, { refresh })
    };
  });

  app.post('/api/runtimes/:runtimeId/update', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime id is required.',
        'invalid_request'
      );
    }
    const body = parseUpdateApplyBody(request.body);
    const result = await runtimeUpdater.applyUpdate(runtimeId, body);
    statusCache.invalidate(runtimeId);
    let allInstallations: readonly RuntimeInstallation[];
    try {
      allInstallations = await runtime.installations.list();
    } catch {
      allInstallations = [result.installation];
    }
    options?.onRuntimesMutated?.(
      allInstallations.length > 0 ? allInstallations : [result.installation]
    );
    return { data: result };
  });

  app.get('/api/runtimes/kinds/:kind/usage', async (request) => {
    const rawKind = (request.params as { kind?: string }).kind;
    if (typeof rawKind !== 'string' || rawKind.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime kind is required.',
        'invalid_request'
      );
    }
    const kind = rawKind.trim();
    const days = parseUsageDaysQuery(request.query);
    const summary = await runtime.executions.summarizeKindUsage({ kind, days });

    const linkedRoles: RuntimeUsageLinkedRole[] = [];
    if (catalog?.availability === 'available') {
      const [installations, roles, runtimeConfigs] = await Promise.all([
        runtime.installations.list(),
        catalog.service.listRoles({ includeArchived: true }),
        catalog.service.listRuntimeConfigs({ includeArchived: true })
      ]);
      const kindInstallById = new Map(
        installations
          .filter((item) => item.kind === kind)
          .map((item) => [item.runtimeId, item])
      );
      const configById = new Map(
        runtimeConfigs.map((config) => [config.runtimeConfigId, config])
      );
      const scopeById = new Map(summary.byScope.map((scope) => [scope.scopeId, scope]));

      for (const role of roles) {
        const config =
          role.runtimeConfigId === undefined ? undefined : configById.get(role.runtimeConfigId);
        const boundInstallation =
          config?.runtimeId === undefined ? undefined : kindInstallById.get(config.runtimeId);
        const boundToRuntime =
          !role.archived &&
          config !== undefined &&
          !config.archived &&
          boundInstallation !== undefined;
        const scope = scopeById.get(role.roleId);
        if (!boundToRuntime && scope === undefined) continue;

        const authSource: RuntimeAuthSource | undefined =
          config?.authSource ??
          (config !== undefined && config.credentialIds.length > 0
            ? 'workbench_credential'
            : undefined);
        const model: ModelSelection | undefined = role.model ?? config?.model;
        const roleTokens = scope?.totalTokens ?? 0;
        const tokenShare =
          summary.totals.totalTokens > 0 ? roleTokens / summary.totals.totalTokens : null;

        linkedRoles.push({
          roleId: role.roleId,
          name: role.name,
          boundToRuntime,
          ...(boundInstallation === undefined
            ? {}
            : {
                runtimeId: boundInstallation.runtimeId,
                runtimeVersion: boundInstallation.version
              }),
          ...(authSource === undefined ? {} : { authSource }),
          ...(model === undefined ? {} : { model }),
          executions: scope?.executions ?? 0,
          activeExecutions: scope?.activeExecutions ?? 0,
          totalTokens: roleTokens,
          tokenShare,
          ...(scope?.lastUsedAt === undefined ? {} : { lastUsedAt: scope.lastUsedAt })
        });
      }

      linkedRoles.sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.executions - left.executions ||
          Number(right.boundToRuntime) - Number(left.boundToRuntime) ||
          left.name.localeCompare(right.name) ||
          left.roleId.localeCompare(right.roleId)
      );
    }

    return {
      data: {
        ...summary,
        linkedRoles
      }
    };
  });

  app.post('/api/runtimes', async (request, reply) => {
    const body = bodyObject(request.body);
    assertKeys(body);
    if (typeof body.executablePath !== 'string' || body.executablePath.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'executablePath' must be an absolute path.",
        'invalid_executable_path'
      );
    }
    const installation = await runtime.installations.register({
      executablePath: body.executablePath,
      ...(body.kind === undefined ? {} : { kind: String(body.kind) })
    });
    statusCache.invalidate(installation.runtimeId);
    options?.onRuntimesMutated?.([installation]);
    reply.code(201);
    return { data: installation };
  });

  app.get('/api/runtimes/:runtimeId/auth-status', async (request, reply) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError('runtime_unavailable', 'A runtime id is required.', 'invalid_request');
    }
    const query = request.query;
    const queryRecord =
      query !== undefined && query !== null && typeof query === 'object' && !Array.isArray(query)
        ? (query as Record<string, unknown>)
        : {};
    const rawProvider = queryRecord.providerId;
    if (rawProvider !== undefined && typeof rawProvider !== 'string') {
      throw new RuntimeModuleError('runtime_unavailable', "'providerId' must be a string.", 'invalid_request');
    }
    const refresh = parseRefreshQuery(queryRecord.refresh);
    const providerId = typeof rawProvider === 'string' && rawProvider.trim() !== ''
      ? rawProvider.trim()
      : undefined;
    let installation: RuntimeInstallation | undefined;
    if (runtime.availability?.installations === 'available') {
      try {
        installation = await runtime.installations.describe(runtimeId);
      } catch {
        installation = undefined;
      }
    }
    const { status, cacheState } = await statusCache.get(
      {
        runtimeId,
        ...(installation === undefined
          ? {}
          : { executablePath: installation.executablePath, version: installation.version }),
        ...(providerId === undefined ? {} : { providerId }),
        ...(refresh ? { refresh: true } : {})
      },
      (forceRefresh) =>
        runtime.nativeStatus.inspect({
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          ...(forceRefresh ? { refresh: true } : {})
        })
    );
    reply.header('x-sidera-status-cache', cacheState);
    let planAvailable = false;
    let planReason: string | undefined;
    if (loginEligible(status)) {
      if (runtime.nativeStatus.planLogin === undefined) {
        planReason = 'native_login_plan_unavailable';
      } else {
        try {
          await runtime.nativeStatus.planLogin({ runtimeId, ...(providerId === undefined ? {} : { providerId }) });
          planAvailable = true;
        } catch (error) {
          planReason = error instanceof RuntimeModuleError
            ? error.reasonCode ?? 'native_login_plan_unavailable'
            : 'native_login_plan_unavailable';
        }
      }
    }
    return {
      data: {
        ...status,
        ...(status.login === undefined
          ? {}
          : {
              loginAction: {
                available: loginHost.available && planAvailable,
                label: loginHost.label,
                ...(planReason === undefined
                  ? loginHost.available
                    ? {}
                    : { reasonCode: 'interactive_host_unavailable' }
                  : { reasonCode: planReason })
              }
            })
      }
    };
  });

  app.post('/api/runtimes/:runtimeId/login', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError('runtime_unavailable', 'A runtime id is required.', 'invalid_request');
    }
    const body = bodyObject(request.body ?? {});
    for (const key of Object.keys(body)) {
      if (key !== 'providerId') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (body.providerId !== undefined && typeof body.providerId !== 'string') {
      throw new RuntimeModuleError('runtime_unavailable', "'providerId' must be a string.", 'invalid_request');
    }
    const providerId = typeof body.providerId === 'string' && body.providerId.trim() !== ''
      ? body.providerId.trim()
      : undefined;
    const status = await runtime.nativeStatus.inspect({
      runtimeId,
      ...(providerId === undefined ? {} : { providerId })
    });
    if (status.auth?.status === 'present') {
      return {
        data: {
          status: 'not_needed',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_account_present'
        }
      };
    }
    if (!loginEligible(status)) {
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: status.auth?.reasonCode ?? 'native_account_unconfirmed'
        }
      };
    }
    if (status.login === undefined || runtime.nativeStatus.planLogin === undefined) {
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_login_unsupported'
        }
      };
    }
    // Authorize and resolve the exact launch plan before consulting host TTY
    // availability. A host policy that denies native.login is a 403 even when
    // this process has no foreground terminal; an authorized no-TTY host is
    // an unavailable handoff with the same scoped copy command.
    let plan;
    try {
      plan = await runtime.nativeStatus.planLogin({
        runtimeId,
        ...(providerId === undefined ? {} : { providerId })
      });
    } catch (error) {
      if (error instanceof RuntimeModuleError && error.reasonCode === 'native_login_forbidden') throw error;
      return {
        data: {
          status: 'unsupported',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'native_login_plan_unavailable'
        }
      };
    }
    if (
      plan.runtimeId !== runtimeId ||
      plan.executablePath !== status.executablePath ||
      (providerId !== undefined && plan.providerId !== providerId)
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native login plan does not match the selected installation.',
        'native_login_plan_mismatch'
      );
    }
    if (!loginHost.available) {
      return {
        data: {
          status: 'unavailable',
          runtimeId,
          ...(providerId === undefined ? {} : { providerId }),
          reasonCode: 'interactive_host_unavailable',
          display: plan.display,
          ...(plan.hint === undefined ? {} : { hint: plan.hint })
        }
      };
    }
    const opened = await loginHost.open(plan);
    if (opened.status === 'opened') {
      statusCache.invalidate(runtimeId);
    }
    return {
      data: {
        ...opened,
        runtimeId,
        ...(providerId === undefined ? {} : { providerId }),
        display: plan.display,
        ...(plan.hint === undefined ? {} : { hint: plan.hint })
      }
    };
  });

  app.get('/api/runtimes/:runtimeId/usage', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime id is required.',
        'invalid_request'
      );
    }
    const days = parseUsageDaysQuery(request.query);
    const summary = await runtime.executions.summarizeUsage({ runtimeId, days });

    const linkedRoles: RuntimeUsageLinkedRole[] = [];
    if (catalog?.availability === 'available') {
      const [roles, runtimeConfigs] = await Promise.all([
        catalog.service.listRoles({ includeArchived: true }),
        catalog.service.listRuntimeConfigs({ includeArchived: true })
      ]);
      const configById = new Map(
        runtimeConfigs.map((config) => [config.runtimeConfigId, config])
      );
      const scopeById = new Map(summary.byScope.map((scope) => [scope.scopeId, scope]));

      for (const role of roles) {
        const config =
          role.runtimeConfigId === undefined ? undefined : configById.get(role.runtimeConfigId);
        const boundToRuntime =
          !role.archived && config !== undefined && !config.archived && config.runtimeId === runtimeId;
        const scope = scopeById.get(role.roleId);
        if (!boundToRuntime && scope === undefined) continue;

        const authSource: RuntimeAuthSource | undefined =
          config?.authSource ??
          (config !== undefined && config.credentialIds.length > 0
            ? 'workbench_credential'
            : undefined);
        const model: ModelSelection | undefined = role.model ?? config?.model;
        const roleTokens = scope?.totalTokens ?? 0;
        const tokenShare =
          summary.totals.totalTokens > 0 ? roleTokens / summary.totals.totalTokens : null;

        linkedRoles.push({
          roleId: role.roleId,
          name: role.name,
          boundToRuntime,
          ...(authSource === undefined ? {} : { authSource }),
          ...(model === undefined ? {} : { model }),
          executions: scope?.executions ?? 0,
          activeExecutions: scope?.activeExecutions ?? 0,
          totalTokens: roleTokens,
          tokenShare,
          ...(scope?.lastUsedAt === undefined ? {} : { lastUsedAt: scope.lastUsedAt })
        });
      }

      linkedRoles.sort(
        (left, right) =>
          right.totalTokens - left.totalTokens ||
          right.executions - left.executions ||
          Number(right.boundToRuntime) - Number(left.boundToRuntime) ||
          left.name.localeCompare(right.name) ||
          left.roleId.localeCompare(right.roleId)
      );
    }

    return {
      data: {
        ...summary,
        linkedRoles
      }
    };
  });

  app.get('/api/runtimes/:runtimeId', async (request) => ({
    data: await runtime.installations.describe((request.params as { runtimeId: string }).runtimeId)
  }));

  app.post('/api/runtimes/:runtimeId/model-inspection', async (request) => {
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (
        key !== 'workspaceDirectory' &&
        key !== 'scopeId' &&
        key !== 'providerId' &&
        key !== 'credentialId' &&
        key !== 'modelId' &&
        key !== 'variant'
      ) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    if (typeof runtimeId !== 'string' || runtimeId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime id is required.',
        'invalid_request'
      );
    }
    if (typeof body.workspaceDirectory !== 'string' || typeof body.scopeId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'workspaceDirectory' and 'scopeId' are required.",
        'invalid_request'
      );
    }
    for (const key of ['providerId', 'credentialId', 'modelId', 'variant'] as const) {
      if (body[key] !== undefined && typeof body[key] !== 'string') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `'${key}' must be a string.`,
          'invalid_request'
        );
      }
    }
    return {
      data: await runtime.models.inspect({
        runtimeId,
        workspaceDirectory: body.workspaceDirectory,
        scopeId: body.scopeId,
        ...(body.providerId === undefined ? {} : { providerId: body.providerId as string }),
        ...(body.credentialId === undefined ? {} : { credentialId: body.credentialId as string }),
        ...(body.modelId === undefined ? {} : { modelId: body.modelId as string }),
        ...(body.variant === undefined ? {} : { variant: body.variant as string })
      })
    };
  });

  app.get('/api/preparations/:preparationId/resources', async (request) => {
    const preparationId = (request.params as { preparationId?: string }).preparationId;
    if (typeof preparationId !== 'string' || preparationId === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A preparation id is required.',
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.getPreparationResources(preparationId)
    };
  });

  app.get('/api/runtimes/:runtimeId/sessions/:sessionId/permissions', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    const sessionId = (request.params as { sessionId?: string }).sessionId;
    if (typeof runtimeId !== 'string' || typeof sessionId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime and Session id are required.',
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.getPermissions({ runtimeId, sessionId })
    };
  });

  app.put('/api/runtimes/:runtimeId/sessions/:sessionId/permissions', async (request) => {
    const runtimeId = (request.params as { runtimeId?: string }).runtimeId;
    const sessionId = (request.params as { sessionId?: string }).sessionId;
    if (typeof runtimeId !== 'string' || typeof sessionId !== 'string') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A runtime and Session id are required.',
        'invalid_request'
      );
    }
    const body = bodyObject(request.body);
    for (const key of Object.keys(body)) {
      if (key !== 'operationId' && key !== 'expectedRevision' && key !== 'rules') {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Request contains unknown field '${key}'.`,
          'invalid_request'
        );
      }
    }
    if (!('rules' in body)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'rules' is required; use null to restore Session inheritance.",
        'invalid_request'
      );
    }
    if (typeof body.operationId !== 'string' || body.operationId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'operationId' must be a non-empty string.",
        'invalid_request'
      );
    }
    if (typeof body.expectedRevision !== 'string' || body.expectedRevision === '') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'expectedRevision' must be a non-empty string.",
        'invalid_request'
      );
    }
    return {
      data: await runtime.nativeSessions.updatePermissions(
        { runtimeId, sessionId },
        {
          operationId: body.operationId,
          expectedRevision: body.expectedRevision,
          rules: body.rules as readonly RuntimePermissionRule[] | null
        }
      )
    };
  });
}

export function runtimeErrorStatus(error: RuntimeModuleError): number {
  switch (error.reasonCode) {
    case 'runtime_not_registered':
    case 'runtime_not_found':
    case 'execution_not_found':
    case 'operation_not_found':
    case 'session_not_found':
    case 'preparation_not_found':
    case 'approval_not_found':
      return 404;
    case 'invalid_executable_path':
    case 'invalid_request':
    case 'invalid_mcp_json':
    case 'invalid_runtime_id':
    case 'invalid_input':
    case 'invalid_sequence':
    case 'missing_scope':
    case 'missing_model':
    case 'workspace_not_absolute':
    case 'workspace_unavailable':
    case 'session_scope_mismatch':
    case 'session_directory_mismatch':
    case 'invalid_permissions':
    case 'invalid_intent':
      return 400;
    case 'native_login_forbidden':
      return 403;
    case 'operation_conflict':
    case 'approval_reply_conflict':
    case 'session_busy':
    case 'runtime_capacity':
    case 'interrupt_pending':
    case 'execution_terminal':
    case 'session_route_mismatch':
    case 'builder_turn_busy':
    case 'builder_readonly_unsupported':
    case 'builder_readonly_resources_disallowed':
    case 'builder_readonly_compaction_disallowed':
    case 'permission_mode_unsupported':
    case 'compaction_unsupported':
    case 'compaction_rejected':
    case 'compaction_aborted':
    case 'compaction_failed':
    case 'compaction_timeout':
    case 'compaction_unconfirmed':
    case 'session_runtime_mismatch':
    case 'runtime_update_in_progress':
    case 'runtime_update_unsupported':
    case 'runtime_busy_active_executions':
      return 409;
    case 'runtime_update_failed':
      return 502;
    case 'runtime_update_timeout':
      return 504;
    default:
      return 503;
  }
}

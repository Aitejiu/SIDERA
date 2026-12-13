import type {
  RuntimeAnalyticsSummary,
  RuntimeInstallation,
  RuntimeUpdateExecutionResult,
  RuntimeUpdateInfo,
  RuntimeUpdateJobSnapshot
} from '../chat/types.js';
import { chatApi } from '../../shared/api/client.js';

export interface RuntimeUpdateErrorState {
  readonly message: string;
  readonly displayCommand: string | null;
}

export interface RuntimeHubState {
  readonly updatesById: Readonly<Record<string, RuntimeUpdateInfo>>;
  readonly jobsByRuntimeId: Readonly<Record<string, RuntimeUpdateJobSnapshot>>;
  readonly optimisticInstallations: Readonly<Record<string, RuntimeInstallation>>;
  readonly optimisticPreferences: Readonly<Record<string, string>>;
  readonly resultsByRuntimeId: Readonly<Record<string, RuntimeUpdateExecutionResult>>;
  readonly errorsByRuntimeId: Readonly<Record<string, RuntimeUpdateErrorState>>;
  readonly inFlightSingleIds: ReadonlySet<string>;
  readonly batchStarting: boolean;
  readonly checkingUpdates: boolean;
  readonly updateCheckError: string | null;
  readonly analyticsVersion: number;
}

type Listener = () => void;

const listeners = new Set<Listener>();
const changedCallbacks = new Set<() => void>();
const analyticsCache = new Map<string, RuntimeAnalyticsSummary>();

let updatesById: Record<string, RuntimeUpdateInfo> = {};
let jobsByRuntimeId: Record<string, RuntimeUpdateJobSnapshot> = {};
let optimisticInstallations: Record<string, RuntimeInstallation> = {};
let optimisticPreferences: Record<string, string> = {};
let resultsByRuntimeId: Record<string, RuntimeUpdateExecutionResult> = {};
let errorsByRuntimeId: Record<string, RuntimeUpdateErrorState> = {};
let inFlightSingleIds = new Set<string>();
let batchStarting = false;
let checkingUpdates = false;
let updateCheckError: string | null = null;
let analyticsVersion = 0;

let checkSeq = 0;
let checkAbortController: AbortController | null = null;
let eventSource: EventSource | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pendingChangedSync = false;

let snapshot: RuntimeHubState = buildSnapshot();

function buildSnapshot(): RuntimeHubState {
  return {
    updatesById: { ...updatesById },
    jobsByRuntimeId: { ...jobsByRuntimeId },
    optimisticInstallations: { ...optimisticInstallations },
    optimisticPreferences: { ...optimisticPreferences },
    resultsByRuntimeId: { ...resultsByRuntimeId },
    errorsByRuntimeId: { ...errorsByRuntimeId },
    inFlightSingleIds: new Set(inFlightSingleIds),
    batchStarting,
    checkingUpdates,
    updateCheckError,
    analyticsVersion
  };
}

function emit(): void {
  snapshot = buildSnapshot();
  for (const listener of listeners) {
    listener();
  }
}

function notifyRuntimesChanged(): void {
  if (changedCallbacks.size === 0) {
    pendingChangedSync = true;
    return;
  }
  pendingChangedSync = false;
  for (const cb of changedCallbacks) {
    try {
      cb();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

function normalizeBareVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

export function deriveUpdateInfoFromExecution(
  result: RuntimeUpdateExecutionResult,
  previous?: RuntimeUpdateInfo | null
): RuntimeUpdateInfo {
  const canOneClickUpdate =
    result.strategy !== 'desktop_app' &&
    result.strategy !== 'manual' &&
    result.status !== 'check_failed' &&
    result.status !== 'managed_externally' &&
    result.status !== 'unsupported';
  return {
    runtimeId: result.updatedRuntimeId,
    kind: result.installation.kind,
    installedVersion: normalizeBareVersion(result.currentVersion),
    latestVersion: result.latestVersion,
    status: result.status,
    updateAvailable: result.status === 'update_available',
    canOneClickUpdate,
    strategy: result.strategy,
    strategyLabel: result.strategyLabel,
    packageName: previous?.packageName ?? null,
    displayCommand:
      result.displayCommand !== '' ? result.displayCommand : (previous?.displayCommand ?? null),
    reason: previous?.status === result.status ? (previous.reason ?? null) : null,
    checkedAt: new Date().toISOString()
  };
}

function hasActiveBackgroundJobs(): boolean {
  for (const job of Object.values(jobsByRuntimeId)) {
    if (job.status === 'queued' || job.status === 'running') {
      return true;
    }
  }
  return false;
}

function syncPollingLoop(): void {
  const shouldPoll = listeners.size > 0 && hasActiveBackgroundJobs();
  if (shouldPoll && pollTimer === null) {
    pollTimer = setInterval(() => {
      if (listeners.size === 0 || !hasActiveBackgroundJobs()) {
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        return;
      }
      void refreshRuntimeHubUpdates({ refresh: false, silent: true });
    }, 1500);
  } else if (!shouldPoll && pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensureEventSource(): void {
  if (listeners.size === 0) return;
  if (eventSource !== null) return;
  if (typeof window === 'undefined' || typeof window.EventSource !== 'function') return;
  try {
    const source = new window.EventSource('/api/ui-events');
    source.addEventListener('runtimes.updates_changed', () => {
      void refreshRuntimeHubUpdates({ refresh: false, silent: true });
    });
    source.addEventListener('runtimes.usage_updated', () => {
      analyticsVersion += 1;
      emit();
    });
    eventSource = source;
  } catch {
    // Ignore SSE unavailability in non-server test environments.
  }
}

function teardownEventSourceIfUnused(): void {
  if (listeners.size > 0) return;
  if (eventSource !== null) {
    eventSource.close();
    eventSource = null;
  }
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export function subscribeRuntimeHub(listener: Listener): () => void {
  listeners.add(listener);
  ensureEventSource();
  syncPollingLoop();
  return () => {
    listeners.delete(listener);
    teardownEventSourceIfUnused();
  };
}

export function registerRuntimeHubChangedCallback(cb: () => void): () => void {
  changedCallbacks.add(cb);
  if (pendingChangedSync) {
    pendingChangedSync = false;
    queueMicrotask(() => {
      if (changedCallbacks.has(cb)) {
        try {
          cb();
        } catch {
          // Ignore subscriber errors.
        }
      }
    });
  }
  return () => {
    changedCallbacks.delete(cb);
  };
}

export function getRuntimeHubSnapshot(): RuntimeHubState {
  return snapshot;
}

export function getCachedRuntimeAnalytics(key: string): RuntimeAnalyticsSummary | undefined {
  return analyticsCache.get(key);
}

export function setCachedRuntimeAnalytics(key: string, data: RuntimeAnalyticsSummary): void {
  if (analyticsCache.size >= 48) {
    const firstKey = analyticsCache.keys().next().value;
    if (firstKey !== undefined) analyticsCache.delete(firstKey);
  }
  analyticsCache.set(key, data);
}

export function reconcileRuntimeHubParentProps(
  runtimes: readonly RuntimeInstallation[],
  preferences: Readonly<Record<string, string>>
): void {
  let changed = false;
  if (Object.keys(optimisticInstallations).length > 0) {
    const byId = new Map(runtimes.map((item) => [item.runtimeId, item] as const));
    const next: Record<string, RuntimeInstallation> = {};
    for (const [id, inst] of Object.entries(optimisticInstallations)) {
      const incoming = byId.get(id);
      if (incoming && incoming.version === inst.version) {
        changed = true;
      } else {
        next[id] = inst;
      }
    }
    if (changed) optimisticInstallations = next;
  }

  if (Object.keys(optimisticPreferences).length > 0) {
    let prefChanged = false;
    const nextPrefs: Record<string, string> = {};
    for (const [kind, id] of Object.entries(optimisticPreferences)) {
      if (preferences[kind] === id) {
        prefChanged = true;
      } else {
        nextPrefs[kind] = id;
      }
    }
    if (prefChanged) {
      optimisticPreferences = nextPrefs;
      changed = true;
    }
  }

  if (changed) emit();
}

export async function refreshRuntimeHubUpdates(options?: {
  readonly refresh?: boolean;
  readonly silent?: boolean;
}): Promise<void> {
  if (typeof chatApi.listRuntimeUpdates !== 'function') return;
  const refresh = options?.refresh === true;
  const silent = options?.silent === true;

  checkAbortController?.abort();
  const controller = new AbortController();
  checkAbortController = controller;
  const seq = ++checkSeq;

  if (refresh) {
    checkingUpdates = true;
    updateCheckError = null;
    emit();
  }

  try {
    const result = await chatApi.listRuntimeUpdates({ refresh }, controller.signal);
    if (controller.signal.aborted || seq !== checkSeq) return;

    let anyJobNewlySucceeded = false;

    if (result && typeof result === 'object' && result.items && typeof result.items === 'object') {
      const incomingItems = result.items;
      const incomingJobs =
        result.jobs && typeof result.jobs === 'object' ? result.jobs : undefined;

      // Reconcile optimistic/completed local state when server reports a different installed version without a matching job.
      for (const [id, info] of Object.entries(incomingItems)) {
        const localOpt = optimisticInstallations[id];
        if (
          localOpt !== undefined &&
          !inFlightSingleIds.has(id) &&
          incomingJobs?.[id]?.status !== 'succeeded' &&
          normalizeBareVersion(localOpt.version) !== normalizeBareVersion(info.installedVersion)
        ) {
          delete optimisticInstallations[id];
          delete resultsByRuntimeId[id];
          if (jobsByRuntimeId[id]?.status === 'succeeded') {
            delete jobsByRuntimeId[id];
          }
        }
        const localRes = resultsByRuntimeId[id];
        if (
          localRes !== undefined &&
          !inFlightSingleIds.has(id) &&
          incomingJobs?.[id]?.status !== 'succeeded' &&
          normalizeBareVersion(localRes.currentVersion) !==
            normalizeBareVersion(info.installedVersion)
        ) {
          delete resultsByRuntimeId[id];
        }
      }

      updatesById = { ...incomingItems };

      if (incomingJobs !== undefined) {
        const prevJobs = jobsByRuntimeId;
        const mergedJobs: Record<string, RuntimeUpdateJobSnapshot> = {};

        // Keep any locally tracked in-flight direct updates until server reports them.
        for (const id of inFlightSingleIds) {
          if (prevJobs[id] !== undefined) {
            mergedJobs[id] = prevJobs[id]!;
          }
        }

        for (const [id, job] of Object.entries(incomingJobs)) {
          const prev = prevJobs[id];
          if (
            prev !== undefined &&
            (prev.status === 'queued' || prev.status === 'running') &&
            job.status === 'succeeded'
          ) {
            anyJobNewlySucceeded = true;
          }
          mergedJobs[id] = job;
        }
        jobsByRuntimeId = mergedJobs;
      }

      updateCheckError = null;
      emit();
      syncPollingLoop();

      if (anyJobNewlySucceeded) {
        notifyRuntimesChanged();
      }
    }
  } catch (err) {
    if (controller.signal.aborted || seq !== checkSeq) return;
    if (refresh && !silent) {
      updateCheckError = err instanceof Error ? err.message : String(err);
      emit();
    }
  } finally {
    if (refresh && seq === checkSeq) {
      checkingUpdates = false;
      emit();
    }
  }
}

export async function runSingleRuntimeUpdate(
  runtime: RuntimeInstallation,
  updateInfo: RuntimeUpdateInfo | null,
  options?: {
    readonly onCompleted?: (result: RuntimeUpdateExecutionResult) => void;
    readonly onFailed?: (error: RuntimeUpdateErrorState) => void;
  }
): Promise<RuntimeUpdateExecutionResult | null> {
  const targetId = runtime.runtimeId;
  const activeJob = jobsByRuntimeId[targetId];
  if (
    inFlightSingleIds.has(targetId) ||
    activeJob?.status === 'queued' ||
    activeJob?.status === 'running'
  ) {
    return null;
  }

  const fallbackDisplayCommand = updateInfo?.displayCommand ?? null;
  const startedAt = new Date().toISOString();
  inFlightSingleIds = new Set(inFlightSingleIds);
  inFlightSingleIds.add(targetId);
  delete errorsByRuntimeId[targetId];

  const optimisticRunningJob: RuntimeUpdateJobSnapshot = {
    jobId: `local-${targetId}-${Date.now()}`,
    runtimeId: targetId,
    kind: runtime.kind,
    status: 'running',
    strategy: updateInfo?.strategy ?? 'manual',
    strategyLabel: updateInfo?.strategyLabel ?? '更新中',
    lockKey: null,
    previousVersion: runtime.version,
    targetVersion: updateInfo?.latestVersion ?? null,
    currentVersion: null,
    updatedRuntimeId: null,
    updated: false,
    displayCommand: fallbackDisplayCommand,
    outputSummary: '',
    errorCode: null,
    errorMessage: null,
    preferenceMigrated: false,
    migratedRuntimeConfigIds: [],
    queuedAt: startedAt,
    startedAt,
    finishedAt: null,
    durationMs: null
  };
  jobsByRuntimeId = { ...jobsByRuntimeId, [targetId]: optimisticRunningJob };
  emit();
  syncPollingLoop();

  try {
    const result = await chatApi.applyRuntimeUpdate(targetId);

    // Abort any stale update check so it cannot overwrite post-update state.
    checkAbortController?.abort();
    checkAbortController = null;
    checkSeq += 1;
    checkingUpdates = false;

    const nextInFlight = new Set(inFlightSingleIds);
    nextInFlight.delete(targetId);
    inFlightSingleIds = nextInFlight;

    optimisticInstallations = {
      ...optimisticInstallations,
      [result.updatedRuntimeId]: result.installation
    };
    if (result.preferenceMigrated) {
      optimisticPreferences = {
        ...optimisticPreferences,
        [result.installation.kind]: result.updatedRuntimeId
      };
    }

    const previousInfo = updatesById[result.runtimeId] ?? updatesById[result.updatedRuntimeId] ?? updateInfo;
    const nextInfo = deriveUpdateInfoFromExecution(result, previousInfo);
    const nextUpdates: Record<string, RuntimeUpdateInfo> = {
      ...updatesById,
      [result.updatedRuntimeId]: nextInfo
    };
    if (result.updatedRuntimeId !== result.runtimeId && updatesById[result.runtimeId]) {
      nextUpdates[result.runtimeId] = {
        ...updatesById[result.runtimeId]!,
        latestVersion: null,
        updateAvailable: false,
        canOneClickUpdate: false,
        status: 'managed_externally',
        displayCommand: null,
        reason: `同一安装目录下已安装更高版本 v${normalizeBareVersion(result.currentVersion)}`
      };
    }
    updatesById = nextUpdates;

    const finishedAt = new Date().toISOString();
    const completedJob: RuntimeUpdateJobSnapshot = {
      ...optimisticRunningJob,
      status: 'succeeded',
      strategy: result.strategy,
      strategyLabel: result.strategyLabel,
      previousVersion: result.previousVersion,
      targetVersion: result.latestVersion ?? optimisticRunningJob.targetVersion,
      currentVersion: result.currentVersion,
      updatedRuntimeId: result.updatedRuntimeId,
      updated: result.updated,
      displayCommand: result.displayCommand || fallbackDisplayCommand,
      outputSummary: result.outputSummary,
      preferenceMigrated: result.preferenceMigrated,
      migratedRuntimeConfigIds: result.migratedRuntimeConfigIds,
      finishedAt,
      durationMs: result.durationMs
    };

    const nextJobs: Record<string, RuntimeUpdateJobSnapshot> = {
      ...jobsByRuntimeId,
      [result.runtimeId]: completedJob,
      [result.updatedRuntimeId]: completedJob
    };
    jobsByRuntimeId = nextJobs;

    resultsByRuntimeId = {
      ...resultsByRuntimeId,
      [result.runtimeId]: result,
      [result.updatedRuntimeId]: result
    };

    emit();
    syncPollingLoop();
    options?.onCompleted?.(result);
    notifyRuntimesChanged();
    return result;
  } catch (err) {
    const nextInFlight = new Set(inFlightSingleIds);
    nextInFlight.delete(targetId);
    inFlightSingleIds = nextInFlight;

    const errorState: RuntimeUpdateErrorState = {
      message: err instanceof Error ? err.message : String(err),
      displayCommand: fallbackDisplayCommand
    };
    errorsByRuntimeId = {
      ...errorsByRuntimeId,
      [targetId]: errorState
    };
    jobsByRuntimeId = {
      ...jobsByRuntimeId,
      [targetId]: {
        ...optimisticRunningJob,
        status: 'failed',
        errorCode: 'runtime_update_failed',
        errorMessage: errorState.message,
        finishedAt: new Date().toISOString()
      }
    };
    emit();
    syncPollingLoop();
    options?.onFailed?.(errorState);
    return null;
  }
}

export async function startRuntimeHubBatchUpdate(
  runtimeIds?: readonly string[]
): Promise<readonly RuntimeUpdateJobSnapshot[]> {
  if (typeof chatApi.startBatchRuntimeUpdates !== 'function' || batchStarting) {
    return [];
  }
  batchStarting = true;
  updateCheckError = null;
  emit();
  try {
    const res = await chatApi.startBatchRuntimeUpdates(
      runtimeIds === undefined ? {} : { runtimeIds }
    );
    const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
    if (jobs.length > 0) {
      const nextJobs: Record<string, RuntimeUpdateJobSnapshot> = { ...jobsByRuntimeId };
      for (const job of jobs) {
        nextJobs[job.runtimeId] = job;
        delete errorsByRuntimeId[job.runtimeId];
      }
      jobsByRuntimeId = nextJobs;
    }
    emit();
    syncPollingLoop();
    return jobs;
  } catch (err) {
    updateCheckError = err instanceof Error ? err.message : String(err);
    emit();
    return [];
  } finally {
    batchStarting = false;
    emit();
  }
}

export function dismissRuntimeUpdateReceipt(runtimeId: string): void {
  let changed = false;
  if (resultsByRuntimeId[runtimeId] !== undefined) {
    const next = { ...resultsByRuntimeId };
    delete next[runtimeId];
    resultsByRuntimeId = next;
    changed = true;
  }
  const job = jobsByRuntimeId[runtimeId];
  if (job !== undefined && (job.status === 'succeeded' || job.status === 'failed')) {
    const nextJobs = { ...jobsByRuntimeId };
    delete nextJobs[runtimeId];
    if (job.updatedRuntimeId !== null && nextJobs[job.updatedRuntimeId]?.jobId === job.jobId) {
      delete nextJobs[job.updatedRuntimeId];
    }
    if (nextJobs[job.runtimeId]?.jobId === job.jobId) {
      delete nextJobs[job.runtimeId];
    }
    jobsByRuntimeId = nextJobs;
    changed = true;
  }
  if (changed) emit();
}

export function dismissRuntimeUpdateError(runtimeId: string): void {
  if (errorsByRuntimeId[runtimeId] === undefined) return;
  const next = { ...errorsByRuntimeId };
  delete next[runtimeId];
  errorsByRuntimeId = next;
  emit();
}

export function clearRuntimeHubUpdates(): void {
  checkAbortController?.abort();
  checkAbortController = null;
  updatesById = {};
  updateCheckError = null;
  emit();
}

export function resetRuntimeHubStoreForTests(): void {
  checkAbortController?.abort();
  checkAbortController = null;
  checkSeq = 0;
  if (eventSource !== null) {
    eventSource.close();
    eventSource = null;
  }
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  updatesById = {};
  jobsByRuntimeId = {};
  optimisticInstallations = {};
  optimisticPreferences = {};
  resultsByRuntimeId = {};
  errorsByRuntimeId = {};
  inFlightSingleIds = new Set();
  batchStarting = false;
  checkingUpdates = false;
  updateCheckError = null;
  analyticsVersion = 0;
  pendingChangedSync = false;
  analyticsCache.clear();
  emit();
}

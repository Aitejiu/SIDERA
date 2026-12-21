import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RuntimeEngine, RuntimeUpgradeResult } from '@sidera/runtime';
import { readJsonFile, writeJsonAtomic0600 } from '../../shared/atomic-json.js';

export type RuntimeUpdateJobStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'unsupported';

export interface RuntimeUpdateJob {
  readonly id: string;
  readonly runtimeId: string;
  readonly status: RuntimeUpdateJobStatus;
  readonly resultKind?: RuntimeUpgradeResult['kind'];
  readonly previousVersion?: string;
  readonly installedVersion?: string;
  readonly reason?: string;
  readonly output?: string;
  readonly error?: string;
  readonly message?: string;
  readonly queuedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface RuntimeUpdateJobManager {
  list(): readonly RuntimeUpdateJob[];
  enqueue(runtimeIds: readonly string[]): readonly RuntimeUpdateJob[];
  dispose(): void;
}

function normalizeStatus(value: unknown): RuntimeUpdateJobStatus {
  if (
    value === 'queued' ||
    value === 'running' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'unsupported'
  ) {
    return value;
  }
  return 'failed';
}

function loadJobs(filePath: string): RuntimeUpdateJob[] {
  const loaded = readJsonFile<{ readonly jobs?: unknown[] } | null>(filePath, null);
  const jobs: RuntimeUpdateJob[] = [];
  if (!Array.isArray(loaded?.jobs)) return jobs;
  for (const raw of loaded.jobs) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== 'string' || typeof record.runtimeId !== 'string') continue;
    jobs.push({
      id: record.id,
      runtimeId: record.runtimeId,
      status: normalizeStatus(record.status),
      ...(record.resultKind === 'upgraded' ||
      record.resultKind === 'up_to_date' ||
      record.resultKind === 'failed' ||
      record.resultKind === 'unsupported'
        ? { resultKind: record.resultKind }
        : {}),
      ...(typeof record.previousVersion === 'string'
        ? { previousVersion: record.previousVersion }
        : {}),
      ...(typeof record.installedVersion === 'string'
        ? { installedVersion: record.installedVersion }
        : {}),
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      ...(typeof record.output === 'string' ? { output: record.output } : {}),
      ...(typeof record.error === 'string' ? { error: record.error } : {}),
      ...(typeof record.message === 'string' ? { message: record.message } : {}),
      queuedAt:
        typeof record.queuedAt === 'string' ? record.queuedAt : new Date().toISOString(),
      ...(typeof record.startedAt === 'string' ? { startedAt: record.startedAt } : {}),
      ...(typeof record.finishedAt === 'string' ? { finishedAt: record.finishedAt } : {})
    });
  }
  return jobs;
}

export function createRuntimeUpdateJobManager(options: {
  readonly runtimeEngine: RuntimeEngine;
  readonly dataDir: string;
  readonly refreshProbe: (runtimeId: string) => Promise<unknown>;
  readonly onJobChanged?: (job: RuntimeUpdateJob) => void;
}): RuntimeUpdateJobManager {
  const filePath = path.join(path.resolve(options.dataDir), 'l4', 'runtime-update-jobs.json');
  const jobs = loadJobs(filePath);
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let chain: Promise<void> = Promise.resolve();

  const save = (): void => {
    writeJsonAtomic0600(filePath, { version: 1, jobs });
  };

  const replaceJob = (next: RuntimeUpdateJob): void => {
    const index = jobs.findIndex((entry) => entry.id === next.id);
    if (index >= 0) jobs[index] = next;
    else jobs.push(next);
    if (jobs.length > 200) jobs.splice(0, jobs.length - 200);
    save();
    try {
      options.onJobChanged?.({ ...next });
    } catch {
      // Observer failures must not affect job persistence.
    }
  };

  const processJob = async (jobId: string): Promise<void> => {
    const job = jobs.find((entry) => entry.id === jobId);
    if (!job) return;
    const startedAt = new Date().toISOString();
    replaceJob({
      ...job,
      status: 'running',
      startedAt
    });

    let result: RuntimeUpgradeResult;
    try {
      const engine = options.runtimeEngine as RuntimeEngine & {
        upgrade?: (
          runtimeId: string
        ) => Promise<RuntimeUpgradeResult> | RuntimeUpgradeResult;
      };
      if (typeof engine.upgrade !== 'function') {
        result = {
          runtimeId: job.runtimeId,
          kind: 'unsupported',
          reason: 'upgrade_not_supported'
        };
      } else {
        const rawResult = await engine.upgrade(job.runtimeId);
        if (rawResult && typeof rawResult === 'object') {
          result = rawResult;
        } else {
          result = {
            runtimeId: job.runtimeId,
            kind: 'failed',
            reason: 'empty_upgrade_result'
          };
        }
      }
    } catch (error) {
      result = {
        runtimeId: job.runtimeId,
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error)
      };
    }

    try {
      await options.refreshProbe(job.runtimeId);
    } catch {
      // Probe refresh is best-effort after the upgrade attempt completes.
    }

    const status: RuntimeUpdateJobStatus =
      result.kind === 'upgraded' || result.kind === 'up_to_date'
        ? 'succeeded'
        : result.kind === 'unsupported'
          ? 'unsupported'
          : 'failed';
    const finishedAt = new Date().toISOString();
    const previousVersion = result.previousVersion ?? job.previousVersion;
    const installedVersion = result.installedVersion ?? job.installedVersion;
    let message = '';
    if (result.kind === 'upgraded') {
      message =
        previousVersion || installedVersion
          ? `已升级 ${previousVersion ?? '未知'} → ${installedVersion ?? '最新'}`
          : '升级完成';
    } else if (result.kind === 'up_to_date') {
      message = '已是最新版本，无需升级';
    } else if (result.kind === 'unsupported') {
      message = result.reason ? `不支持自动升级：${result.reason}` : '不支持自动升级';
    } else {
      message = result.reason ? `升级失败：${result.reason}` : '升级失败';
    }

    replaceJob({
      ...job,
      status,
      resultKind: result.kind,
      ...(previousVersion ? { previousVersion } : {}),
      ...(installedVersion ? { installedVersion } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.output ? { output: result.output } : {}),
      ...(result.kind === 'failed'
        ? { error: result.reason ?? 'upgrade_failed' }
        : {}),
      message,
      startedAt,
      finishedAt
    });
  };

  const schedule = (jobId: string): void => {
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      chain = chain
        .then(() => processJob(jobId))
        .catch(() => {
          // processJob captures engine errors into persisted job state.
        });
    }, 0);
    pendingTimers.add(timer);
  };

  return {
    list(): readonly RuntimeUpdateJob[] {
      return [...jobs]
        .map((job) => ({ ...job }))
        .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt));
    },

    enqueue(runtimeIds: readonly string[]): readonly RuntimeUpdateJob[] {
      const queuedAt = new Date().toISOString();
      const created: RuntimeUpdateJob[] = [];
      for (const runtimeId of runtimeIds) {
        const job: RuntimeUpdateJob = {
          id: `rtjob-${randomUUID()}`,
          runtimeId,
          status: 'queued',
          queuedAt
        };
        jobs.push(job);
        save();
        created.push({ ...job });
        schedule(job.id);
      }
      return created;
    },

    dispose(): void {
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
    }
  };
}

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  fstatSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

import type {
  RuntimeAccountUsage,
  RuntimeConfiguredProvider,
  RuntimeModelEntry
} from '@sidera/runtime';

export interface RuntimeInstallation {
  readonly runtimeId: string;
  readonly kind: string;
  readonly version: string;
  readonly executablePath: string;
  readonly registeredAt?: string;
  readonly capabilities?: {
    readonly metadata?: {
      readonly status: string;
    };
  };
}

export interface RuntimeNativeStatus {
  readonly runtimeId: string;
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: string;
  readonly brand?: unknown;
  readonly nativeStore?: unknown;
  readonly models: readonly RuntimeModelEntry[];
  readonly auth?: {
    readonly status: 'present' | 'missing';
    readonly providerId?: string;
    readonly providerLabel?: string;
    readonly method?: string;
    readonly accountLabel?: string;
    readonly detail?: string;
    readonly reasonCode?: string;
    readonly configuredProviders?: readonly RuntimeConfiguredProvider[];
  };
  readonly accountUsage?: RuntimeAccountUsage | null;
  readonly login?: unknown;
}

const CACHE_SCHEMA_VERSION = 1;
const MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_RUNTIME_STATUS_STALE_AFTER_MS = 5 * 60_000;
export const DEFAULT_RUNTIME_STATUS_REFRESH_INTERVAL_MS = 15 * 60_000;
export const DEFAULT_RUNTIME_STATUS_WARMUP_DELAY_MS = 1_500;
const DEFAULT_WARMUP_CONCURRENCY = 4;

export interface RuntimeStatusCacheLookup {
  readonly runtimeId: string;
  readonly executablePath?: string;
  readonly version?: string;
  readonly providerId?: string;
  readonly refresh?: boolean;
}

export type RuntimeStatusCacheState = 'hit' | 'stale' | 'miss' | 'bypass';

export interface RuntimeStatusCacheResult {
  readonly status: RuntimeNativeStatus;
  readonly cacheState: RuntimeStatusCacheState;
}

interface StoredStatusEntry {
  readonly key: string;
  readonly runtimeId: string;
  readonly executablePath: string;
  readonly version: string;
  readonly providerId: string;
  readonly cachedAtMs: number;
  readonly status: RuntimeNativeStatus;
}

interface PersistedStatusCacheFile {
  readonly version: typeof CACHE_SCHEMA_VERSION;
  readonly entries: readonly StoredStatusEntry[];
}

export interface RuntimeStatusCacheOptions {
  readonly filePath?: string;
  readonly staleAfterMs?: number;
  readonly now?: () => number;
  readonly onUpdated?: (status: RuntimeNativeStatus) => void;
}

export interface RuntimeStatusBackgroundRefreshOptions {
  readonly warmupDelayMs?: number;
  readonly intervalMs?: number;
  readonly listTargets: () => Promise<readonly RuntimeInstallation[]>;
  readonly fetcher: (runtimeId: string, refresh: boolean) => Promise<RuntimeNativeStatus>;
}

export function buildRuntimeStatusCacheKey(parts: {
  readonly runtimeId: string;
  readonly executablePath: string;
  readonly version: string;
  readonly providerId?: string;
}): string {
  return `${parts.runtimeId}::${parts.executablePath}::${parts.version}::${parts.providerId ?? ''}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCacheableStatus(status: RuntimeNativeStatus): boolean {
  return status.auth?.status === 'present';
}

function sanitizeStatusForPersistence(status: RuntimeNativeStatus): RuntimeNativeStatus {
  return {
    runtimeId: status.runtimeId,
    executablePath: status.executablePath,
    executableVersion: status.executableVersion,
    checkedAt: status.checkedAt,
    ...(status.brand === undefined ? {} : { brand: status.brand }),
    ...(status.nativeStore === undefined ? {} : { nativeStore: status.nativeStore }),
    models: status.models,
    ...(status.auth === undefined ? {} : { auth: status.auth }),
    ...(status.accountUsage === undefined ? {} : { accountUsage: status.accountUsage }),
    ...(status.login === undefined ? {} : { login: status.login })
  };
}

function isValidStoredEntry(value: unknown): value is StoredStatusEntry {
  if (!isPlainRecord(value)) return false;
  if (
    typeof value.key !== 'string' ||
    typeof value.runtimeId !== 'string' ||
    typeof value.executablePath !== 'string' ||
    typeof value.version !== 'string' ||
    typeof value.providerId !== 'string' ||
    typeof value.cachedAtMs !== 'number' ||
    !Number.isFinite(value.cachedAtMs) ||
    !isPlainRecord(value.status)
  ) {
    return false;
  }
  const status = value.status;
  return (
    typeof status.runtimeId === 'string' &&
    status.runtimeId === value.runtimeId &&
    typeof status.executablePath === 'string' &&
    typeof status.executableVersion === 'string' &&
    typeof status.checkedAt === 'string' &&
    Array.isArray(status.models) &&
    isCacheableStatus(status as unknown as RuntimeNativeStatus)
  );
}

function statusChanged(previous: RuntimeNativeStatus | undefined, next: RuntimeNativeStatus): boolean {
  if (previous === undefined) return true;
  if (
    previous.auth?.status !== next.auth?.status ||
    previous.auth?.reasonCode !== next.auth?.reasonCode ||
    previous.executableVersion !== next.executableVersion ||
    previous.executablePath !== next.executablePath ||
    previous.models.length !== next.models.length
  ) {
    return true;
  }
  return (
    JSON.stringify(previous.models) !== JSON.stringify(next.models) ||
    JSON.stringify(previous.accountUsage ?? null) !== JSON.stringify(next.accountUsage ?? null)
  );
}

/**
 * Verifies no component between an existing directory and the target file path
 * is a symbolic link before reading or writing.
 */
function hasSymlinkAtTarget(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

function normalizeDarwinSystemAlias(targetPath: string): string {
  if (process.platform !== 'darwin') return targetPath;
  for (const prefix of ['/var', '/tmp', '/etc'] as const) {
    if (targetPath === prefix || targetPath.startsWith(`${prefix}/`)) {
      return `/private${targetPath}`;
    }
  }
  return targetPath;
}

function hasSymlinkInExistingDir(dirPath: string): boolean {
  let current = normalizeDarwinSystemAlias(path.resolve(dirPath));
  while (true) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * Persistent stale-while-revalidate (SWR) cache for sanitized `RuntimeNativeStatus`
 * snapshots (auth readiness, model catalog, and sanitized quota windows).
 *
 * - Never persists secrets, credentials, environment maps, or non-`present` auth states.
 * - Persists atomically (`0o600`, temp-file rename, symlink-refused) when `filePath` is set;
 *   falls back to strictly in-memory storage when `filePath` is omitted.
 * - Coalesces concurrent fetches (single-flight) and isolates generation counters so
 *   stale in-flight refreshes cannot overwrite explicit `refresh=true` or invalidated entries.
 */
export class RuntimeStatusCache {
  readonly #filePath: string | undefined;
  readonly #staleAfterMs: number;
  readonly #now: () => number;
  readonly #onUpdated: ((status: RuntimeNativeStatus) => void) | undefined;
  readonly #entries = new Map<string, StoredStatusEntry>();
  readonly #generations = new Map<string, number>();
  readonly #inFlight = new Map<string, Promise<RuntimeNativeStatus>>();
  readonly #backgroundTasks = new Set<Promise<void>>();
  #diskLoaded = false;
  #warmupTimer: ReturnType<typeof setTimeout> | undefined;
  #refreshTimer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: RuntimeStatusCacheOptions = {}) {
    this.#filePath = options.filePath === undefined ? undefined : path.resolve(options.filePath);
    this.#staleAfterMs = Math.max(0, options.staleAfterMs ?? DEFAULT_RUNTIME_STATUS_STALE_AFTER_MS);
    this.#now = options.now ?? (() => Date.now());
    this.#onUpdated = options.onUpdated;
  }

  get filePath(): string | undefined {
    return this.#filePath;
  }

  #ensureLoaded(): void {
    if (this.#diskLoaded) return;
    this.#diskLoaded = true;
    if (this.#filePath === undefined) return;
    if (hasSymlinkInExistingDir(path.dirname(this.#filePath)) || hasSymlinkAtTarget(this.#filePath)) {
      return;
    }
    let fd: number | undefined;
    try {
      fd = openSync(this.#filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CACHE_FILE_BYTES) return;
      const raw = readFileSync(fd, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainRecord(parsed) || parsed.version !== CACHE_SCHEMA_VERSION || !Array.isArray(parsed.entries)) {
        return;
      }
      for (const candidate of parsed.entries) {
        if (!isValidStoredEntry(candidate)) continue;
        const canonicalKey = buildRuntimeStatusCacheKey({
          runtimeId: candidate.runtimeId,
          executablePath: candidate.executablePath,
          version: candidate.version,
          providerId: candidate.providerId
        });
        this.#entries.set(canonicalKey, { ...candidate, key: canonicalKey });
      }
    } catch {
      // Ignore corrupt or missing cache files; next live probe will repopulate.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure.
        }
      }
    }
  }

  #persist(): void {
    if (this.#closed || this.#filePath === undefined) return;
    const dir = path.dirname(this.#filePath);
    const fileName = path.basename(this.#filePath);
    let tmpPath: string | undefined;
    try {
      if (hasSymlinkInExistingDir(dir) || hasSymlinkAtTarget(this.#filePath)) {
        return;
      }
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (hasSymlinkInExistingDir(dir) || hasSymlinkAtTarget(this.#filePath)) {
        return;
      }
      const payload: PersistedStatusCacheFile = {
        version: CACHE_SCHEMA_VERSION,
        entries: [...this.#entries.values()]
      };
      tmpPath = path.join(dir, `.${fileName}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
      writeFileSync(tmpPath, JSON.stringify(payload), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx'
      });
      chmodSync(tmpPath, 0o600);
      if (hasSymlinkAtTarget(this.#filePath)) {
        rmSync(tmpPath, { force: true });
        tmpPath = undefined;
        return;
      }
      renameSync(tmpPath, this.#filePath);
      tmpPath = undefined;
      try {
        chmodSync(this.#filePath, 0o600);
      } catch {
        // Best-effort permission tightening.
      }
    } catch {
      if (tmpPath !== undefined) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // Ignore cleanup failure.
        }
      } else {
        try {
          for (const entry of readdirSync(dir)) {
            if (entry.startsWith(`.${fileName}.${process.pid}.`) && entry.endsWith('.tmp')) {
              rmSync(path.join(dir, entry), { force: true });
            }
          }
        } catch {
          // Ignore cleanup failure.
        }
      }
    }
  }

  #findEntry(lookup: RuntimeStatusCacheLookup): StoredStatusEntry | undefined {
    const providerId = lookup.providerId ?? '';
    if (lookup.executablePath !== undefined && lookup.version !== undefined) {
      const exactKey = buildRuntimeStatusCacheKey({
        runtimeId: lookup.runtimeId,
        executablePath: lookup.executablePath,
        version: lookup.version,
        providerId
      });
      return this.#entries.get(exactKey);
    }
    return undefined;
  }

  #deleteForRuntimeProvider(runtimeId: string, providerId: string): boolean {
    let removed = false;
    for (const [key, entry] of this.#entries) {
      if (entry.runtimeId === runtimeId && entry.providerId === providerId) {
        this.#entries.delete(key);
        removed = true;
      }
    }
    return removed;
  }

  #record(
    runtimeId: string,
    providerId: string,
    status: RuntimeNativeStatus,
    generation: number
  ): void {
    if (this.#closed) return;
    if ((this.#generations.get(runtimeId) ?? 0) !== generation) return;
    if (!isCacheableStatus(status)) {
      if (this.#deleteForRuntimeProvider(runtimeId, providerId)) {
        this.#persist();
      }
      return;
    }
    const sanitized = sanitizeStatusForPersistence(status);
    const key = buildRuntimeStatusCacheKey({
      runtimeId: sanitized.runtimeId,
      executablePath: sanitized.executablePath,
      version: sanitized.executableVersion,
      providerId
    });
    const previous = this.#entries.get(key)?.status;
    // Remove superseded executable/version entries for the same runtimeId + providerId.
    for (const [existingKey, existing] of this.#entries) {
      if (existing.runtimeId === runtimeId && existing.providerId === providerId && existingKey !== key) {
        this.#entries.delete(existingKey);
      }
    }
    const cachedAtMs = this.#now();
    this.#entries.set(key, {
      key,
      runtimeId: sanitized.runtimeId,
      executablePath: sanitized.executablePath,
      version: sanitized.executableVersion,
      providerId,
      cachedAtMs,
      status: sanitized
    });
    this.#persist();
    if (statusChanged(previous, sanitized)) {
      try {
        this.#onUpdated?.(sanitized);
      } catch {
        // Never allow observer errors to break status reads or background refreshes.
      }
    }
  }

  #fetchSingleFlight(
    lookup: RuntimeStatusCacheLookup,
    refresh: boolean,
    generation: number,
    fetcher: (refresh: boolean) => Promise<RuntimeNativeStatus>
  ): Promise<RuntimeNativeStatus> {
    const providerId = lookup.providerId ?? '';
    const flightKey = `${lookup.runtimeId}\0${lookup.executablePath ?? ''}\0${lookup.version ?? ''}\0${providerId}\0${generation}\0${refresh ? '1' : '0'}`;
    const existing = this.#inFlight.get(flightKey);
    if (existing !== undefined) return existing;
    const task = fetcher(refresh)
      .then((status) => {
        this.#record(lookup.runtimeId, providerId, status, generation);
        return status;
      })
      .finally(() => {
        if (this.#inFlight.get(flightKey) === task) {
          this.#inFlight.delete(flightKey);
        }
      });
    this.#inFlight.set(flightKey, task);
    return task;
  }

  #trackBackground(task: Promise<unknown>): void {
    let wrapped: Promise<void>;
    wrapped = task
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        this.#backgroundTasks.delete(wrapped);
      });
    this.#backgroundTasks.add(wrapped);
  }

  async get(
    lookup: RuntimeStatusCacheLookup,
    fetcher: (refresh: boolean) => Promise<RuntimeNativeStatus>
  ): Promise<RuntimeStatusCacheResult> {
    this.#ensureLoaded();
    const providerId = lookup.providerId ?? '';
    let generation = this.#generations.get(lookup.runtimeId) ?? 0;

    if (lookup.refresh === true) {
      generation += 1;
      this.#generations.set(lookup.runtimeId, generation);
      if (this.#deleteForRuntimeProvider(lookup.runtimeId, providerId)) {
        this.#persist();
      }
      const status = await this.#fetchSingleFlight(lookup, true, generation, fetcher);
      return { status, cacheState: 'bypass' };
    }

    const cached = this.#findEntry(lookup);
    if (cached !== undefined && isCacheableStatus(cached.status)) {
      const ageMs = this.#now() - cached.cachedAtMs;
      if (ageMs >= 0 && ageMs < this.#staleAfterMs) {
        return { status: cached.status, cacheState: 'hit' };
      }
      if (!this.#closed) {
        this.#trackBackground(this.#fetchSingleFlight(lookup, true, generation, fetcher));
      }
      return { status: cached.status, cacheState: 'stale' };
    }

    const status = await this.#fetchSingleFlight(lookup, false, generation, fetcher);
    return { status, cacheState: 'miss' };
  }

  invalidate(runtimeId: string): void {
    this.#ensureLoaded();
    this.#generations.set(runtimeId, (this.#generations.get(runtimeId) ?? 0) + 1);
    let removed = false;
    for (const [key, entry] of this.#entries) {
      if (entry.runtimeId === runtimeId) {
        this.#entries.delete(key);
        removed = true;
      }
    }
    if (removed) this.#persist();
  }

  async warmup(
    targets: readonly RuntimeInstallation[],
    fetcher: (runtimeId: string, refresh: boolean) => Promise<RuntimeNativeStatus>,
    options?: { readonly force?: boolean }
  ): Promise<void> {
    if (this.#closed) return;
    this.#ensureLoaded();
    const supported = targets.filter((item) => item.capabilities?.metadata?.status === 'supported');
    if (supported.length === 0) return;

    const force = options?.force === true;
    const queue = supported.filter((item) => {
      if (force) return true;
      const cached = this.#findEntry({
        runtimeId: item.runtimeId,
        executablePath: item.executablePath,
        version: item.version
      });
      if (cached === undefined) return true;
      const ageMs = this.#now() - cached.cachedAtMs;
      return ageMs < 0 || ageMs >= this.#staleAfterMs;
    });
    if (queue.length === 0) return;

    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(DEFAULT_WARMUP_CONCURRENCY, queue.length) },
      async () => {
        while (!this.#closed && cursor < queue.length) {
          const target = queue[cursor]!;
          cursor += 1;
          const generation = this.#generations.get(target.runtimeId) ?? 0;
          try {
            await this.#fetchSingleFlight(
              {
                runtimeId: target.runtimeId,
                executablePath: target.executablePath,
                version: target.version
              },
              force,
              generation,
              (refresh) => fetcher(target.runtimeId, refresh)
            );
          } catch {
            // Isolate individual runtime warmup failures.
          }
        }
      }
    );
    await Promise.allSettled(workers);
  }

  startBackgroundRefresh(options: RuntimeStatusBackgroundRefreshOptions): void {
    if (this.#closed) return;
    const warmupDelayMs = Math.max(0, options.warmupDelayMs ?? DEFAULT_RUNTIME_STATUS_WARMUP_DELAY_MS);
    const intervalMs = Math.max(0, options.intervalMs ?? DEFAULT_RUNTIME_STATUS_REFRESH_INTERVAL_MS);

    const runCycle = (force: boolean): void => {
      if (this.#closed) return;
      this.#trackBackground(
        (async () => {
          let targets: readonly RuntimeInstallation[];
          try {
            targets = await options.listTargets();
          } catch {
            return;
          }
          if (this.#closed) return;
          await this.warmup(targets, options.fetcher, { force });
        })()
      );
    };

    if (this.#warmupTimer === undefined) {
      this.#warmupTimer = setTimeout(() => {
        this.#warmupTimer = undefined;
        runCycle(false);
      }, warmupDelayMs);
      this.#warmupTimer.unref?.();
    }

    if (intervalMs > 0 && this.#refreshTimer === undefined) {
      this.#refreshTimer = setInterval(() => {
        runCycle(true);
      }, intervalMs);
      this.#refreshTimer.unref?.();
    }
  }

  beginClose(): void {
    this.#closed = true;
    if (this.#warmupTimer !== undefined) {
      clearTimeout(this.#warmupTimer);
      this.#warmupTimer = undefined;
    }
    if (this.#refreshTimer !== undefined) {
      clearInterval(this.#refreshTimer);
      this.#refreshTimer = undefined;
    }
  }

  async close(): Promise<void> {
    this.beginClose();
    if (this.#backgroundTasks.size > 0) {
      await Promise.allSettled([...this.#backgroundTasks]);
    }
  }
}

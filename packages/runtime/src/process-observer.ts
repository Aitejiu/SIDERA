import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OBSERVER_NAME = 'macos-process-observer';
const OBSERVER_TIMEOUT_MS = 3_000;
const OBSERVER_MAX_OUTPUT = 4 * 1024;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const START_PATTERN = /^\d+\.\d{6}$/;

export interface ProcessIdentity {
  readonly start: string;
  readonly fingerprint: string;
}

export type ProcessObservation =
  | { readonly status: 'alive'; readonly identity: ProcessIdentity }
  | { readonly status: 'exited' }
  | { readonly status: 'unknown'; readonly error: string; readonly start?: string };

export type OwnedObservation = 'owned' | 'generation_changed' | 'exited' | 'unknown';

export interface MacosObserverStatus {
  readonly available: boolean;
  readonly path: string;
  readonly error?: string;
}

export function identityComplete(
  expected: { readonly startTicks?: string; readonly cmdlineHash?: string } | null | undefined
): expected is { readonly startTicks: string; readonly cmdlineHash: string } {
  return expected !== null && expected !== undefined &&
    typeof expected.startTicks === 'string' && expected.startTicks.length > 0 &&
    typeof expected.cmdlineHash === 'string' && expected.cmdlineHash.length > 0;
}

export function recordedIdentity(
  observation: ProcessObservation
): { readonly startTicks: string; readonly cmdlineHash: string } | undefined {
  return observation.status === 'alive'
    ? { startTicks: observation.identity.start, cmdlineHash: observation.identity.fingerprint }
    : undefined;
}

/**
 * Pure ownership decision shared by the manager and tests. An exited process is
 * independent of the recorded identity; a different start is an old
 * generation; an incomplete or changed fingerprint is unknown and must not be
 * signaled.
 */
export function classifyOwnedObservation(
  observation: ProcessObservation,
  expected: { readonly startTicks?: string; readonly cmdlineHash?: string } | null | undefined
): OwnedObservation {
  if (observation.status === 'exited') return 'exited';
  if (observation.status === 'unknown') {
    if (
      identityComplete(expected) &&
      observation.start !== undefined &&
      observation.start !== expected.startTicks
    ) {
      return 'generation_changed';
    }
    return 'unknown';
  }
  if (!identityComplete(expected)) return 'unknown';
  if (observation.identity.start !== expected.startTicks) return 'generation_changed';
  if (observation.identity.fingerprint !== expected.cmdlineHash) return 'unknown';
  return 'owned';
}

export function observeLinuxProcess(pid: number, expectedStart?: string): ProcessObservation {
  if (!Number.isInteger(pid) || pid < 2) {
    return { status: 'unknown', error: 'invalid_pid' };
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    try {
      process.kill(pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ESRCH'
        ? { status: 'exited' }
        : { status: 'unknown', error: code ?? 'signal_probe' };
    }
    return { status: 'unknown', error: 'stat_unreadable' };
  }
  const end = stat.lastIndexOf(')');
  if (end < 0) return { status: 'unknown', error: 'stat_malformed' };
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  if (fields[0] === 'Z' || fields[0] === 'X') return { status: 'exited' };
  const startTicks = fields[19];
  if (startTicks === undefined || !/^\d+$/.test(startTicks)) {
    return { status: 'unknown', error: 'start_unreadable' };
  }
  if (expectedStart !== undefined && startTicks !== expectedStart) {
    return { status: 'unknown', error: 'generation_changed', start: startTicks };
  }
  let cmdlineHash: string;
  try {
    cmdlineHash = createHash('sha256').update(readFileSync(`/proc/${pid}/cmdline`)).digest('hex');
  } catch {
    return { status: 'unknown', error: 'cmdline_unreadable', start: startTicks };
  }
  return { status: 'alive', identity: { start: startTicks, fingerprint: cmdlineHash } };
}

export function macosObserverPath(): string {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const collocated = path.join(directory, OBSERVER_NAME);
  if (existsSync(collocated)) return collocated;
  return path.join(directory, '..', 'dist', OBSERVER_NAME);
}

let cachedMacosSuccess: MacosObserverStatus | undefined;

export function checkMacosObserver(): MacosObserverStatus {
  if (process.platform !== 'darwin') return { available: true, path: '' };
  if (cachedMacosSuccess !== undefined) return cachedMacosSuccess;
  const helper = macosObserverPath();
  try {
    accessSync(helper, constants.X_OK);
    const result = spawnSync(helper, ['--self-test'], {
      encoding: 'utf8',
      timeout: OBSERVER_TIMEOUT_MS,
      maxBuffer: OBSERVER_MAX_OUTPUT,
      env: {}
    });
    if (result.error !== undefined || result.status !== 0) {
      throw new Error(result.error?.message ?? `observer exit ${result.status}`);
    }
    const value = JSON.parse(String(result.stdout ?? '').trim()) as { pass?: unknown };
    if (value.pass !== true) throw new Error('observer self-test failed');
    cachedMacosSuccess = { available: true, path: helper };
    return cachedMacosSuccess;
  } catch (error) {
    return {
      available: false,
      path: helper,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export function parseMacosObserverOutput(
  output: string,
  pid: number
): ProcessObservation {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    return { status: 'unknown', error: 'observer_malformed' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { status: 'unknown', error: 'observer_malformed' };
  }
  const record = value as Record<string, unknown>;
  if (record.pid !== pid) return { status: 'unknown', error: 'observer_pid_mismatch' };
  if (record.status === 'gone') return { status: 'exited' };
  if (record.status === 'unknown') {
    return {
      status: 'unknown',
      error: typeof record.error === 'string' ? record.error : 'observer_unknown',
      ...(typeof record.startMicros === 'string' && START_PATTERN.test(record.startMicros)
        ? { start: record.startMicros }
        : {})
    };
  }
  if (
    record.status !== 'ok' ||
    typeof record.startMicros !== 'string' ||
    !START_PATTERN.test(record.startMicros) ||
    typeof record.argvHash !== 'string' ||
    !HASH_PATTERN.test(record.argvHash)
  ) {
    return { status: 'unknown', error: 'observer_incomplete' };
  }
  return {
    status: 'alive',
    identity: { start: record.startMicros, fingerprint: record.argvHash }
  };
}

export function observeDarwinWithHelper(
  helper: string,
  pid: number
): ProcessObservation {
  if (!Number.isInteger(pid) || pid < 2) {
    return { status: 'unknown', error: 'invalid_pid' };
  }
  const result = spawnSync(helper, ['--pid', String(pid)], {
    encoding: 'utf8',
    timeout: OBSERVER_TIMEOUT_MS,
    maxBuffer: OBSERVER_MAX_OUTPUT,
    env: {}
  });
  if (result.error !== undefined || result.status !== 0) {
    return {
      status: 'unknown',
      error: result.error?.message ?? `observer exit ${result.status}`
    };
  }
  return parseMacosObserverOutput(String(result.stdout ?? '').trim(), pid);
}

export function observeProcessSync(pid: number): ProcessObservation {
  if (process.platform !== 'darwin') return observeLinuxProcess(pid);
  const status = checkMacosObserver();
  if (!status.available) return { status: 'unknown', error: 'observer_unavailable' };
  return observeDarwinWithHelper(status.path, pid);
}

export function observeProcess(pid: number, expectedStart?: string): Promise<ProcessObservation> {
  if (process.platform !== 'darwin') return Promise.resolve(observeLinuxProcess(pid, expectedStart));
  const status = checkMacosObserver();
  if (!status.available) {
    return Promise.resolve({ status: 'unknown', error: 'observer_unavailable' });
  }
  return new Promise((resolve) => {
    execFile(
      status.path,
      ['--pid', String(pid)],
      { encoding: 'utf8', timeout: OBSERVER_TIMEOUT_MS, maxBuffer: OBSERVER_MAX_OUTPUT, env: {} },
      (error, stdout) => {
        if (error !== null) {
          resolve({ status: 'unknown', error: error.message });
          return;
        }
        resolve(parseMacosObserverOutput(String(stdout ?? '').trim(), pid));
      }
    );
  });
}

#!/usr/bin/env node
/**
 * Production MCP stdio launcher.
 *
 * Source of the runtime logic: docs/private/evidence/w08/stdio-launcher/repair-1
 * (private proof only). This file is self-contained Node builtins so it can be
 * compiled to a sibling JS entry and spawned without a bundler.
 *
 * It does not parse JSON-RPC, does not proxy MCP, and never prints target env.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

const observerModule = await import(
  new URL(
    import.meta.url.endsWith('.ts') ? './process-observer.ts' : './process-observer.js',
    import.meta.url
  ).href
) as typeof import('./process-observer.js');

const SCHEMA = 'workbench.runtime-mcp-descriptor-v1';
const STATE_SCHEMA = 'workbench.runtime-mcp-launch-state-v1';
const BASE_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL'];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INTERNAL_TARGET_ENV = /^(?:WORKBENCH_MCP_SECRET_|WORKBENCH_MCP_SLOT_)/;
// ABI permits 64 target env names of up to 16 KiB each; JSON escaping can
// expand control characters up to six bytes per input byte, plus overhead.
const MAX_ENV = 64;

function invalid(reason: string): Error {
  return new Error(`launcher_invalid:${reason}`);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
function safeName(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,80}$/.test(value)) {
    throw invalid('name');
  }
  return value;
}
function safeCommand(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 128 ||
    value.some((part) => typeof part !== 'string' || part.length === 0 || part.includes('\u0000'))
  ) {
    throw invalid('command');
  }
  return [...value];
}
function safeEnvName(value: unknown): string {
  if (typeof value !== 'string' || !ENV_NAME.test(value)) throw invalid('env_name');
  if (value === 'WORKBENCH_OPENCODE_MODEL_KEY' || INTERNAL_TARGET_ENV.test(value)) {
    throw invalid('internal_env');
  }
  return value;
}
function safeLiteral(value: unknown): string {
  if (typeof value !== 'string' || value.length > 16 * 1024 || value.includes('\u0000')) {
    throw invalid('literal');
  }
  return value;
}
function validateDescriptor(value: unknown): {
  command: string[];
  cwd: string;
  baseEnv: string[];
  literalEnv: Record<string, string>;
  secretSlots: Record<string, string>;
} {
  if (!isRecord(value)) throw invalid('descriptor_shape');
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'baseEnv,command,cwd,literalEnv,schema,secretSlots') throw invalid('descriptor_keys');
  if (value.schema !== SCHEMA) throw invalid('descriptor_schema');
  const command = safeCommand(value.command);
  if (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || value.cwd.includes('\u0000')) {
    throw invalid('cwd');
  }
  if (!Array.isArray(value.baseEnv) || value.baseEnv.length > BASE_ENV.length) {
    throw invalid('base_env');
  }
  const seenBase = new Set();
  for (const name of value.baseEnv as unknown[]) {
    if (typeof name !== 'string' || !BASE_ENV.includes(name) || seenBase.has(name)) {
      throw invalid('base_env');
    }
    seenBase.add(name);
  }
  if (!isRecord(value.literalEnv) || Object.keys(value.literalEnv).length > MAX_ENV) {
    throw invalid('literal_env');
  }
  const literalEnv = Object.create(null);
  for (const [name, literal] of Object.entries(value.literalEnv as Record<string, unknown>)) {
    safeEnvName(name);
    literalEnv[name] = safeLiteral(literal);
  }
  if (!isRecord(value.secretSlots) || Object.keys(value.secretSlots).length > MAX_ENV) {
    throw invalid('secret_slots');
  }
  const secretSlots = Object.create(null);
  for (const [name, slot] of Object.entries(value.secretSlots as Record<string, unknown>)) {
    safeEnvName(name);
    if (typeof slot !== 'string' || !ENV_NAME.test(slot)) throw invalid('secret_slot');
    if (Object.prototype.hasOwnProperty.call(literalEnv, name)) throw invalid('secret_overlap');
    secretSlots[name] = slot;
  }
  if (Object.keys(literalEnv).length + Object.keys(secretSlots).length > MAX_ENV) {
    throw invalid('env_limit');
  }
  return { command, cwd: value.cwd, baseEnv: [...value.baseEnv], literalEnv, secretSlots };
}

function targetEnvironment(
  descriptor: ReturnType<typeof validateDescriptor>,
  source: NodeJS.ProcessEnv
): Record<string, string> {
  const target = Object.create(null);
  for (const name of descriptor.baseEnv) {
    if (typeof source[name] === 'string') target[name] = source[name];
  }
  for (const [name, value] of Object.entries(descriptor.literalEnv)) target[name] = value;
  for (const [name, slot] of Object.entries(descriptor.secretSlots)) {
    const value = source[slot];
    if (typeof value !== 'string' || value.length === 0) {
      throw invalid('secret_slot_missing');
    }
    target[name] = value;
  }
  return target;
}

function recordedIdentity(pid: number): { startTicks: string; cmdlineHash: string } | null {
  const observation = observerModule.observeProcessSync(pid);
  return observation.status === 'alive'
    ? { startTicks: observation.identity.start, cmdlineHash: observation.identity.fingerprint }
    : null;
}

function parseArgs(argv: readonly string[]): {
  descriptorPath: string;
  expectedDigest: string;
  descriptorSize: number;
  stateDir: string;
  name: string;
} {
  function arg(name: string): string | undefined {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  }
  const descriptorPath = arg('--descriptor');
  const expectedDigest = arg('--digest');
  const sizeValue = arg('--size');
  const stateDir = arg('--state-dir');
  const name = arg('--name');
  if (
    typeof descriptorPath !== 'string' ||
    !path.isAbsolute(descriptorPath) ||
    typeof expectedDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expectedDigest) ||
    typeof sizeValue !== 'string' ||
    !/^[1-9][0-9]*$/.test(sizeValue) ||
    !Number.isSafeInteger(Number(sizeValue)) ||
    typeof stateDir !== 'string' ||
    !path.isAbsolute(stateDir) ||
    typeof name !== 'string'
  ) {
    throw invalid('arguments');
  }
  return {
    descriptorPath,
    expectedDigest,
    descriptorSize: Number(sizeValue),
    stateDir,
    name: safeName(name)
  };
}

const args = parseArgs(process.argv.slice(2));
const ownerPid = process.ppid;
const ownerIdentity = recordedIdentity(ownerPid);
const wrapperIdentity = recordedIdentity(process.pid);
const stateFile = path.join(
  args.stateDir,
  `${args.name}.${ownerPid}.${ownerIdentity?.startTicks ?? 'unknown'}.json`
);
mkdirSync(args.stateDir, { recursive: true, mode: 0o700 });
if (process.platform === 'darwin' && (ownerIdentity === null || wrapperIdentity === null)) {
  const state = {
    schema: STATE_SCHEMA,
    name: args.name,
    descriptorDigest: args.expectedDigest,
    ownerPid,
    ownerIdentity,
    wrapperPid: process.pid,
    wrapperIdentity,
    targetPid: null,
    phase: 'macos_identity_unavailable',
    targetExit: null,
    targetSignal: null,
    error: 'macos_process_observer_unavailable',
    updatedAt: new Date().toISOString()
  };
  try {
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // The exit code and stderr still report the unavailable identity gate.
  }
  process.stderr.write('mcp launcher error: macos_process_observer_unavailable\n');
  process.exit(78);
}

let target: ChildProcessByStdio<Writable, Readable, null> | null = null;
let targetPid: number | null = null;
let targetExit: number | null = null;
let targetSignal: NodeJS.Signals | null = null;
let targetClosed = false;
let targetStdoutEnded = false;
let finished = false;
let shuttingDown = false;
let shutdownReason = 'running';
let eofTimer: NodeJS.Timeout | null = null;
let termTimer: NodeJS.Timeout | null = null;
let forceTimer: NodeJS.Timeout | null = null;
let closeFlushTimer: NodeJS.Timeout | null = null;
let identity: Record<string, unknown> = {};
let descriptorDigest = args.expectedDigest;

function writeState(extra: Record<string, unknown> = {}) {
  if (finished && extra.force !== true) return;
  const body: Record<string, unknown> = {
    schema: STATE_SCHEMA,
    name: args.name,
    descriptorDigest,
    ownerPid,
    ownerIdentity,
    wrapperPid: process.pid,
    targetPid,
    phase: shutdownReason,
    targetExit,
    targetSignal,
    ...identity,
    updatedAt: new Date().toISOString(),
    ...extra
  };
  delete body.force;
  try {
    const temporary = `${stateFile}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, stateFile);
  } catch {
    // State is an audit/cleanup fact; never print target data.
  }
}

function clearTimers() {
  if (eofTimer) clearTimeout(eofTimer);
  if (termTimer) clearTimeout(termTimer);
  if (forceTimer) clearTimeout(forceTimer);
  if (closeFlushTimer) clearTimeout(closeFlushTimer);
  eofTimer = null;
  termTimer = null;
  forceTimer = null;
  closeFlushTimer = null;
}

function finish(phase: string, code: number | null, signal: NodeJS.Signals | null) {
  if (finished) return;
  finished = true;
  clearTimers();
  shutdownReason = phase;
  targetExit = code ?? targetExit;
  targetSignal = signal ?? targetSignal;
  writeState({ phase, force: true });
  process.exit(signal ? 1 : code ?? 1);
}

function fail(reason: string, exitCode = 78) {
  if (finished) return;
  finished = true;
  clearTimers();
  shutdownReason = reason;
  writeState({ phase: reason, error: reason, force: true });
  process.stderr.write(`mcp launcher error: ${reason}\n`);
  process.exit(exitCode);
}

function maybeFinishAfterClose() {
  if (!targetClosed) return;
  if (targetStdoutEnded) {
    if (!closeFlushTimer) {
      closeFlushTimer = setTimeout(() => {
        closeFlushTimer = null;
        if (!finished) {
          process.stdout.write('', () => finish('target_exit', targetExit, targetSignal));
        }
      }, 20);
    }
    return;
  }
  if (!closeFlushTimer) {
    closeFlushTimer = setTimeout(() => {
      closeFlushTimer = null;
      if (!finished) {
        process.stdout.write('', () => finish('target_exit', targetExit, targetSignal));
      }
    }, 250);
  }
}

function forceKill(): void {
  if (finished || targetClosed || !target) return;
  try {
    target.kill('SIGKILL');
  } catch {
    // Wait for the actual close fact.
  }
  forceTimer = setTimeout(() => {
    forceTimer = null;
    if (!finished && !targetClosed) finish('target_unreaped', null, 'SIGKILL');
  }, 1000);
}

function escalate(reason: string): void {
  if (finished || targetClosed || !target) return;
  shutdownReason = reason;
  writeState({ phase: reason });
  try {
    target.stdin?.end();
  } catch {
    // ignore
  }
  try {
    target.kill('SIGTERM');
  } catch {
    // Wait for the actual close fact.
  }
  termTimer = setTimeout(() => {
    termTimer = null;
    forceKill();
  }, 2000);
}

function shutdown(reason: string): void {
  if (finished || targetClosed || shuttingDown) return;
  shuttingDown = true;
  shutdownReason = reason;
  writeState({ phase: reason });
  try {
    target?.stdin?.end();
  } catch {
    // ignore
  }
  if (reason === 'stdin_eof' || reason === 'target_stdin_error') {
    eofTimer = setTimeout(() => {
      eofTimer = null;
      if (!finished && !targetClosed) escalate(reason);
    }, 250);
  } else {
    escalate(reason);
  }
}

let spawnFailed = false;
try {
  const fd = openSync(args.descriptorPath, 'r');
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== args.descriptorSize) throw invalid('descriptor_size_mismatch');
    bytes = Buffer.alloc(args.descriptorSize);
    let offset = 0;
    while (offset < args.descriptorSize) {
      const read = readSync(fd, bytes, offset, args.descriptorSize - offset, offset);
      if (read <= 0) throw invalid('descriptor_read_incomplete');
      offset += read;
    }
  } finally {
    closeSync(fd);
  }
  if (digest(bytes) !== args.expectedDigest) throw invalid('descriptor_digest_mismatch');
  descriptorDigest = args.expectedDigest;
  const descriptor = validateDescriptor(JSON.parse(bytes.toString('utf8')));
  const env = targetEnvironment(descriptor, process.env);
  identity = { wrapperIdentity };
  writeState({ phase: 'starting' });
  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(descriptor.command[0]!, descriptor.command.slice(1), {
      cwd: descriptor.cwd,
      env,
      stdio: ['pipe', 'pipe', 'ignore']
    });
  } catch {
    spawnFailed = true;
    throw new Error('launcher_spawn_failed');
  }
  target = child;
  targetPid = child.pid ?? null;
  let targetIdentityUnknown = false;
  if (child.pid !== undefined) {
    const targetObservation = observerModule.observeProcessSync(child.pid);
    if (targetObservation.status === 'alive') {
      identity.targetIdentity = {
        startTicks: targetObservation.identity.start,
        cmdlineHash: targetObservation.identity.fingerprint
      };
    } else if (process.platform === 'darwin' && targetObservation.status === 'unknown') {
      targetIdentityUnknown = true;
      identity.identityError = 'macos_target_identity_unknown';
    }
  }
  writeState({ phase: targetIdentityUnknown ? 'target_identity_unavailable' : 'running' });
  child.once('error', () => finish('target_spawn_error', 127, null));
  child.once('close', (code, signal) => {
    targetClosed = true;
    targetExit = code ?? null;
    targetSignal = signal ?? null;
    writeState({ phase: signal ? 'target_signal' : 'target_exit' });
    maybeFinishAfterClose();
  });
  child.stdout.once('end', () => {
    targetStdoutEnded = true;
    maybeFinishAfterClose();
  });
  child.stdout.once('error', () => {
    targetStdoutEnded = true;
    maybeFinishAfterClose();
  });
  process.on('SIGTERM', () => shutdown('wrapper_SIGTERM'));
  process.on('SIGINT', () => shutdown('wrapper_SIGINT'));
  if (targetIdentityUnknown) {
    child.stdout.resume();
    if (!shuttingDown) shutdown('target_identity_unavailable');
  } else {
    process.stdin.pipe(child.stdin);
    child.stdout.pipe(process.stdout, { end: false });
    process.stdin.on('end', () => shutdown('stdin_eof'));
    process.stdin.on('close', () => shutdown('stdin_eof'));
    process.stdin.on('error', () => shutdown('stdin_eof'));
    process.stdout.on('error', () => shutdown('wrapper_stdout_error'));
    child.stdin.on('error', () => shutdown('target_stdin_error'));
  }
} catch (error) {
  if (spawnFailed) {
    finish('target_spawn_error', 127, null);
  } else {
    fail(error instanceof Error && error.message.startsWith('launcher_invalid:')
      ? error.message.slice('launcher_invalid:'.length)
      : 'descriptor_error');
  }
}

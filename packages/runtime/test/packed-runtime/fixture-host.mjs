#!/usr/bin/env node
// Public-package host for S1. It imports only @workbench/runtime, owns its
// temporary SQLite adapter, and executes against synthetic OpenCode/Codex
// protocols. No repo source, Chat, Catalog or real Native/account is loaded.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  LocalOwnerRuntimeAuthorizer,
  LocalRuntimeDiscovery,
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  runtimeMigrations
} from '@workbench/runtime';

const argv = process.argv.slice(2);
function arg(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
const fixtureOpencode = arg('--opencode');
const fixtureCodex = arg('--codex');
const fixtureMcp = arg('--mcp');
const root = arg('--root') ?? mkdtempSync(path.join(tmpdir(), 'workbench-s1-host-'));
mkdirSync(root, { recursive: true, mode: 0o700 });
const result = {
  schema: 'workbench.runtime-package/s1-host/1',
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  root,
  opencode: null,
  codex: null,
  mcp: null,
  mcpEarlyExit: null,
  closeRejection: null,
  closeTimeout: null,
  discovery: null,
  registration: null,
  factory: null
};

class Database {
  #db;
  constructor(file) {
    this.#db = new DatabaseSync(file);
  }
  prepare(sql) {
    return this.#db.prepare(sql);
  }
  exec(sql) {
    this.#db.exec(sql);
  }
  transaction(fn) {
    return () => {
      this.#db.exec('BEGIN');
      try {
        const value = fn();
        this.#db.exec('COMMIT');
        return value;
      } catch (error) {
        try {
          this.#db.exec('ROLLBACK');
        } catch {
          // keep original
        }
        throw error;
      }
    };
  }
  close() {
    this.#db.close();
  }
}

function applyMigrations(db) {
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return runtimeMigrations.length;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(read, timeout = 15000, label = 'condition') {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() >= deadline) throw new Error(`timed out: ${label}`);
    await wait(25);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitGone(pids, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (pids.every((pid) => !pidAlive(pid))) return true;
    if (Date.now() >= deadline) return false;
    await wait(25);
  }
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), timeoutMs);
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function identityComplete(identity) {
  return identity !== null &&
    typeof identity === 'object' &&
    typeof identity.startTicks === 'string' &&
    /^\d+\.\d{6}$/.test(identity.startTicks) &&
    typeof identity.cmdlineHash === 'string' &&
    /^[0-9a-f]{64}$/.test(identity.cmdlineHash);
}

function spawnSentinel() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore'
  });
}

async function closeOwned(module, sentinel, timeoutMs = 10000) {
  let closeError;
  const closePromise = module.close();
  closePromise.catch(() => undefined);
  try {
    await withTimeout(closePromise, timeoutMs, 'module close');
  } catch (error) {
    closeError = error;
  }
  const sentinelAlive = pidAlive(sentinel.pid);
  sentinel.kill('SIGKILL');
  await waitGone([sentinel.pid]);
  return { closeError, sentinelAlive };
}

async function allEvents(runtime, executionId) {
  const rows = [];
  let after = 0;
  for (;;) {
    const page = await runtime.executions.events(executionId, after, 100);
    rows.push(...page.events);
    after = page.nextSequence;
    if (!page.hasMore) return rows;
  }
}

function settings(scopeId, model, extra = {}) {
  return {
    roleRevision: 1,
    scopeId,
    model,
    instructions: ['Synthetic package-external host.'],
    skills: [],
    mcp: [],
    ...extra
  };
}

function openDatabase(file) {
  const db = new Database(file);
  const migrations = applyMigrations(db);
  return { db, migrations };
}

async function opencodeRun() {
  const base = path.join(root, 'opencode');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const workspace = path.join(base, 'workspace');
  const dataRoot = path.join(base, 'data');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const { db, migrations } = openDatabase(path.join(base, 'runtime.sqlite'));
  const secretId = randomUUID();
  const scopeId = randomUUID();
  const module = createRuntimeModule({
    database: db,
    dataRoot,
    probeVersion: async (executable) =>
      executable === fixtureOpencode ? 'v2.2.7' : 'v0.170.0',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 1, value: 'fixture-provider-key' };
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    streamReadyTimeoutMs: 12000
  });
  let sentinel;
  let closeAttempted = false;
  try {
    const installation = await module.installations.register({
      executablePath: fixtureOpencode,
      kind: 'opencode'
    });
    const request = {
      operationId: randomUUID(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: workspace,
      input: { text: 'package external opencode turn' },
      settings: settings(scopeId, {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      }, { credentialIds: [secretId] })
    };
    const started = await module.executions.start(request);
    if (started.status !== 'accepted' || typeof started.executionId !== 'string') {
      throw new Error(`opencode start not accepted: ${JSON.stringify(started)}`);
    }
    const snapshot = await waitFor(async () => {
      const value = await module.executions.observe(started.executionId);
      return ['succeeded', 'failed', 'interrupted', 'unknown'].includes(value.state)
        ? value
        : undefined;
    }, 15000, 'opencode terminal');
    const events = await allEvents(module, started.executionId);
    const original = await module.executions.getOperation(request.operationId);
    const duplicate = await module.executions.start(request);
    const receiptStatus = [started.status, original.status, duplicate.status];
    if (
      started.operationId !== request.operationId ||
      original?.operationId !== request.operationId ||
      duplicate.operationId !== request.operationId ||
      original?.executionId !== started.executionId ||
      duplicate.executionId !== started.executionId ||
      receiptStatus.some((status) => status !== 'accepted')
    ) {
      throw new Error('opencode operation receipt changed status or identity');
    }
    sentinel = spawnSentinel();
    const sentinelPid = sentinel.pid;
    const closed = await closeOwned(module, sentinel);
    closeAttempted = true;
    sentinel = undefined;
    const statePath = [dataRoot, workspace]
      .map((directory) => path.join(directory, 'opencode-fixture-state.json'))
      .find(existsSync);
    if (statePath === undefined) throw new Error('opencode fixture state missing after close');
    const fixtureState = JSON.parse(readFileSync(statePath, 'utf8'));
    const spawnMarkerPaths = [dataRoot, workspace]
      .map((directory) => path.join(directory, 'opencode-fixture-spawn.json'))
      .filter(existsSync);
    const childPid = fixtureState.pid;
    const childGone = await waitGone([childPid]);
    const terminalEvents = events.filter((event) => event.kind === 'terminal');
    const reply = events
      .filter((event) => event.kind === 'reply.delta')
      .map((event) => String(event.data.delta ?? ''))
      .join('');
    const sequences = events.map((event) => event.sequence);
    const contiguous = sequences.every((sequence, index) => sequence === index + 1);
    const nativeSessionId = snapshot.nativeSessionRef?.sessionId ?? null;
    result.opencode = {
      migrations,
      runtimeId: installation.runtimeId,
      operationId: request.operationId,
      executionId: started.executionId,
      state: snapshot.state,
      lastEventSequence: snapshot.lastEventSequence,
      reply,
      terminal: terminalEvents.length,
      terminalOutcome: terminalEvents[0]?.data?.outcome ?? null,
      contiguous,
      duplicateSameIdentity: true,
      receiptStatus,
      nativePrompts: fixtureState.prompts,
      nativeSessions: fixtureState.sessions,
      nativeSessionId,
      nativeSessionIds: fixtureState.sessionIds ?? [],
      spawnMarkers: spawnMarkerPaths.map((file) => path.relative(base, file)),
      childPid,
      childGone,
      sentinelPid,
      sentinelStillAlive: closed.sentinelAlive,
      contract: snapshot.contractVersion === WORKBENCH_CONTRACT_VERSION
    };
    if (
      snapshot.state !== 'succeeded' ||
      snapshot.lastEventSequence !== events.at(-1)?.sequence ||
      !contiguous ||
      terminalEvents.length !== 1 ||
      result.opencode.terminalOutcome !== 'succeeded' ||
      reply !== 'fixture reply' ||
      fixtureState.prompts !== 1 ||
      fixtureState.sessions !== 1 ||
      !Array.isArray(fixtureState.sessionIds) ||
      fixtureState.sessionIds.length !== 1 ||
      fixtureState.sessionIds[0] !== nativeSessionId ||
      childGone === false ||
      !closed.sentinelAlive ||
      spawnMarkerPaths.length !== 1 ||
      snapshot.contractVersion !== WORKBENCH_CONTRACT_VERSION ||
      closed.closeError !== undefined
    ) {
      throw new Error('opencode journey did not meet terminal/session/cleanup invariants');
    }
  } finally {
    if (sentinel !== undefined) sentinel.kill('SIGKILL');
    if (!closeAttempted) {
      await withTimeout(module.close(), 2000, 'opencode cleanup close').catch(() => undefined);
    }
    db.close();
  }
}

async function codexRun() {
  const base = path.join(root, 'codex');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const workspace = path.join(base, 'workspace');
  const dataRoot = path.join(base, 'data');
  const codexHome = path.join(base, 'home');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const { db, migrations } = openDatabase(path.join(base, 'runtime.sqlite'));
  const scopeId = randomUUID();
  const module = createRuntimeModule({
    database: db,
    dataRoot,
    codexHomeDirectory: codexHome,
    probeVersion: async (executable) =>
      executable === fixtureCodex ? 'v0.170.0' : 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        return { credentialId, version: 1, value: 'unused' };
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    streamReadyTimeoutMs: 12000,
    metadataTimeoutMs: 5000
  });
  let sentinel;
  let closeAttempted = false;
  try {
    const installation = await module.installations.register({
      executablePath: fixtureCodex,
      kind: 'codex'
    });
    const request = {
      operationId: randomUUID(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: workspace,
      input: { text: 'package external codex turn' },
      settings: settings(scopeId, {
        providerId: 'fixture-provider',
        modelId: 'fixture-model',
        variant: 'xhigh'
      }, {
        authSource: 'native_current',
        thinking: { variant: 'xhigh' },
        credentialIds: []
      })
    };
    const started = await module.executions.start(request);
    if (started.status !== 'accepted' || typeof started.executionId !== 'string') {
      throw new Error(`codex start not accepted: ${JSON.stringify(started)}`);
    }
    const snapshot = await waitFor(async () => {
      const value = await module.executions.observe(started.executionId);
      return ['succeeded', 'failed', 'interrupted', 'unknown'].includes(value.state)
        ? value
        : undefined;
    }, 15000, 'codex terminal');
    const events = await allEvents(module, started.executionId);
    const original = await module.executions.getOperation(request.operationId);
    const duplicate = await module.executions.start(request);
    const receiptStatus = [started.status, original.status, duplicate.status];
    if (
      started.operationId !== request.operationId ||
      original?.operationId !== request.operationId ||
      duplicate.operationId !== request.operationId ||
      original?.executionId !== started.executionId ||
      duplicate.executionId !== started.executionId ||
      receiptStatus.some((status) => status !== 'accepted')
    ) {
      throw new Error('codex operation receipt changed status or identity');
    }
    sentinel = spawnSentinel();
    const sentinelPid = sentinel.pid;
    const closed = await closeOwned(module, sentinel);
    closeAttempted = true;
    sentinel = undefined;
    const stateFiles = [
      path.join(dataRoot, 'codex-fixture-state.jsonl'),
      path.join(workspace, 'codex-fixture-state.jsonl')
    ].filter(existsSync);
    const lines = stateFiles.flatMap((file) =>
      readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    );
    const pids = [...new Set(lines.map((line) => line.pid))];
    const turns = lines.filter((line) => line.method === 'turn/start').length;
    const reads = lines.filter((line) =>
      ['thread/read', 'thread/turns/list', 'thread/resume'].includes(line.method)
    ).length;
    const gone = await waitGone(pids);
    const terminalEvents = events.filter((event) => event.kind === 'terminal');
    const reply = events
      .filter((event) => event.kind === 'reply.delta')
      .map((event) => String(event.data.delta ?? ''))
      .join('');
    const sequences = events.map((event) => event.sequence);
    const contiguous = sequences.every((sequence, index) => sequence === index + 1);
    const nativeSessionId = snapshot.nativeSessionRef?.sessionId ?? null;
    result.codex = {
      migrations,
      runtimeId: installation.runtimeId,
      operationId: request.operationId,
      executionId: started.executionId,
      state: snapshot.state,
      lastEventSequence: snapshot.lastEventSequence,
      reply,
      terminal: terminalEvents.length,
      terminalOutcome: terminalEvents[0]?.data?.outcome ?? null,
      contiguous,
      duplicateSameIdentity: true,
      receiptStatus,
      nativeTurns: turns,
      nativeReads: reads,
      nativeChildren: pids.length,
      nativeSessionId,
      spawned: stateFiles.length > 0,
      childPids: pids,
      childGone: gone,
      sentinelPid,
      sentinelStillAlive: closed.sentinelAlive,
      contract: snapshot.contractVersion === WORKBENCH_CONTRACT_VERSION
    };
    if (
      snapshot.state !== 'succeeded' ||
      snapshot.lastEventSequence !== events.at(-1)?.sequence ||
      !contiguous ||
      terminalEvents.length !== 1 ||
      result.codex.terminalOutcome !== 'succeeded' ||
      reply !== 'fixture reply' ||
      turns !== 1 ||
      pids.length === 0 ||
      !gone ||
      !closed.sentinelAlive ||
      nativeSessionId !== 'thread-fixture' ||
      stateFiles.length === 0 ||
      snapshot.contractVersion !== WORKBENCH_CONTRACT_VERSION ||
      closed.closeError !== undefined
    ) {
      throw new Error('codex journey did not meet terminal/session/cleanup invariants');
    }
  } finally {
    if (sentinel !== undefined) sentinel.kill('SIGKILL');
    if (!closeAttempted) {
      await withTimeout(module.close(), 2000, 'codex cleanup close').catch(() => undefined);
    }
    db.close();
  }
}

async function runMcpLauncher(options) {
  const {
    base,
    command,
    summaryPath,
    stateDir,
    name
  } = options;
  const descriptorPath = path.join(base, 'descriptor.json');
  const descriptor = {
    schema: 'workbench.runtime-mcp-descriptor-v1',
    command,
    cwd: base,
    baseEnv: ['PATH', 'HOME'],
    literalEnv: { MCP_LITERAL: 'literal-not-expanded' },
    secretSlots: { MCP_SECRET: 'S1_MCP_SECRET' }
  };
  const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
  writeFileSync(descriptorPath, bytes, { mode: 0o600 });
  const digest = createHash('sha256').update(bytes).digest('hex');
  const launcher = realpathSync(new URL('./mcp-stdio-launcher.js', import.meta.resolve('@workbench/runtime')).pathname);
  const child = spawn(process.execPath, [
    launcher,
    '--descriptor', descriptorPath,
    '--digest', digest,
    '--size', String(bytes.length),
    '--state-dir', stateDir,
    '--name', name
  ], {
    cwd: base,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? base,
      S1_MCP_SECRET: 's1-synthetic-secret',
      S1_PARENT_ONLY: 'must-not-reach-target'
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  let stdinError;
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  child.stdin.on('error', (error) => { stdinError = error; });
  const exitPromise = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const closePromise = new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  try {
    const summaryWait = waitFor(
      () => existsSync(summaryPath) ? true : undefined,
      5000,
      'mcp target summary'
    );
    summaryWait.catch(() => undefined);
    const first = await Promise.race([
      summaryWait.then(() => 'summary'),
      exitPromise.then((exit) => ({ exit }))
    ]);
    if (first !== 'summary') {
      throw new Error(`mcp launcher exited before target summary: ${JSON.stringify(first.exit)}; stderr=${stderr.slice(-400)}`);
    }
    try {
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      child.stdin.end();
    } catch (error) {
      throw new Error(`mcp stdin write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const exit = await withTimeout(closePromise, 5000, 'mcp launcher close');
    if (stdinError !== undefined) throw stdinError;
    return { launcher, digest, exit, stdout, stderr };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await withTimeout(exitPromise, 2000, 'mcp launcher cleanup').catch(() => undefined);
    }
    throw error;
  }
}

async function mcpRun() {
  const base = path.join(root, 'mcp');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const observerPath = path.join(
    path.dirname(realpathSync(new URL('./mcp-stdio-launcher.js', import.meta.resolve('@workbench/runtime')).pathname)),
    'macos-process-observer'
  );
  const selfTest = spawnSync(observerPath, ['--self-test'], { encoding: 'utf8', env: {}, timeout: 5000 });
  const selfObservation = spawnSync(observerPath, ['--pid', String(process.pid)], { encoding: 'utf8', env: {}, timeout: 5000 });
  const summaryPath = path.join(base, 'target.json');
  const stateDir = path.join(base, 'state');
  const launched = await runMcpLauncher({
    base,
    command: [process.execPath, fixtureMcp, '--summary', summaryPath, '--tail', 's1-tail'],
    summaryPath,
    stateDir,
    name: 's1-owned-mcp'
  });
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const stateName = readdirSync(stateDir).find((name) => name.endsWith('.json'));
  if (stateName === undefined) throw new Error('MCP launcher state missing after target exit');
  const state = JSON.parse(readFileSync(path.join(stateDir, stateName), 'utf8'));
  const gone = await waitGone([summary.pid]);
  let observerSelf = null;
  let observerSelfTest = null;
  try {
    observerSelfTest = JSON.parse(String(selfTest.stdout ?? '').trim());
    observerSelf = JSON.parse(String(selfObservation.stdout ?? '').trim());
  } catch {
    // assertions below report the failed artifact
  }
  result.mcp = {
    launcher: launched.launcher,
    observer: {
      path: observerPath,
      sha256: createHash('sha256').update(readFileSync(observerPath)).digest('hex'),
      selfTestExit: selfTest.status,
      selfTest: observerSelfTest,
      selfObservationExit: selfObservation.status,
      selfObservation: observerSelf
    },
    exit: launched.exit,
    stdout: launched.stdout,
    stderrTail: launched.stderr.slice(-400),
    target: {
      pid: summary.pid,
      literal: summary.literal,
      envNames: summary.envNames,
      secretSha256: summary.secretSha256,
      cwd: summary.cwd
    },
    state: {
      phase: state.phase,
      ownerPid: state.ownerPid,
      ownerIdentity: identityComplete(state.ownerIdentity),
      wrapperIdentity: identityComplete(state.wrapperIdentity),
      targetIdentity: identityComplete(state.targetIdentity),
      targetPid: state.targetPid,
      targetExit: state.targetExit,
      targetSignal: state.targetSignal,
      descriptorDigest: state.descriptorDigest
    },
    childGone: gone
  };
  if (
    launched.exit.code !== 0 ||
    launched.exit.signal !== null ||
    !launched.stdout.includes('"method":"ping"') ||
    !launched.stdout.includes('s1-tail') ||
    summary.literal !== 'literal-not-expanded' ||
    !summary.envNames.includes('MCP_SECRET') ||
    summary.envNames.includes('S1_PARENT_ONLY') ||
    state.phase !== 'target_exit' ||
    state.ownerPid !== process.pid ||
    !identityComplete(state.ownerIdentity) ||
    !identityComplete(state.wrapperIdentity) ||
    !identityComplete(state.targetIdentity) ||
    state.targetPid !== summary.pid ||
    state.targetExit !== 0 ||
    state.targetSignal !== null ||
    state.descriptorDigest !== launched.digest ||
    !gone ||
    selfTest.status !== 0 ||
    observerSelfTest?.pass !== true ||
    selfObservation.status !== 0 ||
    observerSelf?.pid !== process.pid ||
    observerSelf?.status !== 'ok' ||
    typeof observerSelf?.argvHash !== 'string'
  ) {
    throw new Error('MCP launcher journey failed');
  }
}

async function mcpEarlyExitRun() {
  const base = path.join(root, 'mcp-early-exit');
  const summaryPath = path.join(base, 'target.json');
  const stateDir = path.join(base, 'state');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  let caught;
  try {
    await runMcpLauncher({
      base,
      command: [process.execPath, '-e', 'process.exit(7)'],
      summaryPath,
      stateDir,
      name: 's1-early-exit'
    });
  } catch (error) {
    caught = error;
  }
  result.mcpEarlyExit = {
    detected: caught !== undefined,
    message: caught instanceof Error ? caught.message : String(caught),
    summaryPresent: existsSync(summaryPath)
  };
  if (
    caught === undefined ||
    !caught.message.includes('mcp launcher exited before target summary') ||
    result.mcpEarlyExit.summaryPresent
  ) {
    throw new Error('MCP early-exit handling failed');
  }
}

async function closeRejectionRun() {
  const sentinel = spawnSentinel();
  const sentinelPid = sentinel.pid;
  const closed = await closeOwned({
    close: async () => {
      throw new Error('synthetic close rejection');
    }
  }, sentinel);
  const gone = await waitGone([sentinelPid]);
  result.closeRejection = {
    detected: closed.closeError instanceof Error &&
      closed.closeError.message === 'synthetic close rejection',
    sentinelPid,
    sentinelGone: gone
  };
  if (!result.closeRejection.detected || !gone) {
    throw new Error('close-rejection sentinel cleanup failed');
  }
}

async function closeTimeoutRun() {
  const sentinel = spawnSentinel();
  const sentinelPid = sentinel.pid;
  const closed = await closeOwned({
    close: () => new Promise(() => undefined)
  }, sentinel, 200);
  const gone = await waitGone([sentinelPid]);
  result.closeTimeout = {
    detected: closed.closeError instanceof Error &&
      closed.closeError.message.includes('timed out: module close'),
    sentinelPid,
    sentinelGone: gone
  };
  if (!result.closeTimeout.detected || !gone) {
    throw new Error('close-timeout sentinel cleanup failed');
  }
}

async function securityRun() {
  const deniedBase = path.join(root, 'security-denied');
  const deniedWorkspace = path.join(deniedBase, 'workspace');
  const deniedData = path.join(deniedBase, 'data');
  mkdirSync(deniedWorkspace, { recursive: true, mode: 0o700 });
  mkdirSync(deniedData, { recursive: true, mode: 0o700 });
  const deniedDb = new Database(path.join(deniedBase, 'runtime.sqlite'));
  applyMigrations(deniedDb);
  let authorizationCalls = 0;
  let secretReads = 0;
  const denied = createRuntimeModule({
    database: deniedDb,
    dataRoot: deniedData,
    probeVersion: async () => 'v2.2.7',
    secretReader: {
      async read(_context, credentialId) {
        secretReads += 1;
        return { credentialId, version: 1, value: 'unused' };
      }
    },
    authorizer: {
      authorize() {
        authorizationCalls += 1;
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'synthetic authorization denied',
          'synthetic_authorization_denied'
        );
      }
    },
    streamReadyTimeoutMs: 5000
  });
  let deniedResult = { status: 'accepted' };
  try {
    const installation = await denied.installations.register({
      executablePath: fixtureOpencode,
      kind: 'opencode'
    });
    deniedResult = await denied.executions.start({
      operationId: randomUUID(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: deniedWorkspace,
      input: { text: 'must not spawn' },
      settings: settings(randomUUID(), {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      }, { credentialIds: [randomUUID()] })
    }).then(
      (value) => ({ status: value.status ?? 'accepted', value }),
      (error) => ({
        status: 'rejected',
        error: {
          runtimeModuleError: error instanceof RuntimeModuleError,
          name: error?.name ?? null,
          code: error?.code ?? null,
          reasonCode: error?.reasonCode ?? null,
          message: error instanceof Error ? error.message : String(error)
        }
      })
    );
  } finally {
    await denied.close();
    deniedDb.close();
  }
  const deniedStateFiles = [deniedData, deniedWorkspace]
    .map((directory) => path.join(directory, 'opencode-fixture-state.json'))
    .filter(existsSync);
  const deniedSpawnFiles = [deniedData, deniedWorkspace]
    .map((directory) => path.join(directory, 'opencode-fixture-spawn.json'))
    .filter(existsSync);
  const deniedRequests = deniedStateFiles.reduce((count, file) => {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    return count + (Array.isArray(state.requests) ? state.requests.length : 0);
  }, 0);

  const unsupportedBase = path.join(root, 'security-unsupported');
  const unsupportedWorkspace = path.join(unsupportedBase, 'workspace');
  const unsupportedData = path.join(unsupportedBase, 'data');
  const unsupportedHome = path.join(unsupportedBase, 'home');
  mkdirSync(unsupportedWorkspace, { recursive: true, mode: 0o700 });
  mkdirSync(unsupportedData, { recursive: true, mode: 0o700 });
  mkdirSync(unsupportedHome, { recursive: true, mode: 0o700 });
  const unsupportedDb = new Database(path.join(unsupportedBase, 'runtime.sqlite'));
  applyMigrations(unsupportedDb);
  let unsupportedSecretReads = 0;
  const unsupported = createRuntimeModule({
    database: unsupportedDb,
    dataRoot: unsupportedData,
    codexHomeDirectory: unsupportedHome,
    probeVersion: async () => 'v0.170.0',
    secretReader: {
      async read() {
        unsupportedSecretReads += 1;
        throw new Error('unused');
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    streamReadyTimeoutMs: 5000
  });
  let unsupportedResult;
  try {
    const installation = await unsupported.installations.register({
      executablePath: fixtureCodex,
      kind: 'codex'
    });
    unsupportedResult = await unsupported.executions.start({
      operationId: randomUUID(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: unsupportedWorkspace,
      input: { text: 'must not turn' },
      settings: settings(randomUUID(), {
        providerId: 'fixture-provider',
        modelId: 'fixture-model',
        variant: 'xhigh'
      }, {
        authSource: 'native_current',
        thinking: { variant: 'xhigh' },
        skills: [{ name: 'fixture-skill', resourceId: randomUUID(), revision: 1, digest: 'a'.repeat(64) }],
        credentialIds: []
      })
    });
  } finally {
    await unsupported.close();
    unsupportedDb.close();
  }
  const codexStateFiles = [
    path.join(unsupportedData, 'codex-fixture-state.jsonl'),
    path.join(unsupportedWorkspace, 'codex-fixture-state.jsonl')
  ].filter(existsSync);
  const codexLines = codexStateFiles.flatMap((file) =>
    readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  );
  const codexTurns = codexLines.filter((line) => line.method === 'turn/start').length;
  const codexReads = codexLines.filter((line) =>
    ['thread/read', 'thread/turns/list', 'thread/resume'].includes(line.method)
  ).length;

  result.security = {
    denied: {
      status: deniedResult.status,
      authorizationCalls,
      secretReads,
      spawnMarkers: deniedSpawnFiles.map((file) => path.relative(deniedBase, file)),
      stateFiles: deniedStateFiles.map((file) => path.relative(deniedBase, file)),
      requests: deniedRequests,
      error: deniedResult.error ?? null
    },
    unsupported: {
      status: unsupportedResult?.status,
      reasonCode: unsupportedResult?.reasonCode,
      secretReads: unsupportedSecretReads,
      spawned: codexStateFiles.length > 0,
      codexTurns,
      codexReads
    }
  };
  if (
    deniedResult.status !== 'rejected' ||
    deniedResult.error?.runtimeModuleError !== true ||
    deniedResult.error?.name !== 'RuntimeModuleError' ||
    deniedResult.error?.code !== 'runtime_unavailable' ||
    deniedResult.error?.reasonCode !== 'synthetic_authorization_denied' ||
    authorizationCalls !== 1 ||
    secretReads !== 0 ||
    deniedSpawnFiles.length !== 0 ||
    deniedStateFiles.length !== 0 ||
    deniedRequests !== 0 ||
    unsupportedResult?.status !== 'rejected' ||
    unsupportedResult?.reasonCode !== 'codex_resources_unsupported' ||
    unsupportedSecretReads !== 0 ||
    codexStateFiles.length !== 0 ||
    codexTurns !== 0 ||
    codexReads !== 0
  ) {
    throw new Error('security fixture did not prove zero side effects');
  }
}

async function discoveryRun() {
  const base = path.join(root, 'discovery');
  const bin1 = path.join(base, 'bin1');
  const bin2 = path.join(base, 'bin2');
  const bin3 = path.join(base, 'bin3');
  const app = path.join(base, 'ChatGPT.app', 'Contents', 'Resources');
  for (const directory of [bin1, bin2, bin3, app]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const marker = path.join(base, 'executed-marker');
  const fake = (pathValue) => {
    writeFileSync(pathValue, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    chmodSync(pathValue, 0o755);
  };
  for (const name of ['opencode', 'codex', 'claude', 'pi']) {
    fake(path.join(bin1, name));
  }
  fake(path.join(bin2, 'codex'));
  fake(path.join(app, 'codex'));
  symlinkSync(path.join(bin1, 'codex'), path.join(bin3, 'codex'));
  let shellLookups = 0;
  const discovery = new LocalRuntimeDiscovery({
    platform: 'darwin',
    env: {
      PATH: [bin1, bin2, bin3].join(path.delimiter),
      HOME: base
    },
    homeDirectory: base,
    projectDirectory: path.join(base, 'not-a-project'),
    knownLocations: [],
    knownFiles: [{ path: path.join(app, 'codex'), kind: 'codex', source: 'mac_app_bundle' }],
    loginShellResolver: async () => {
      shellLookups += 1;
      return { paths: {} };
    }
  });
  const observed = await discovery.discover();
  const kinds = [...new Set(observed.candidates.map((candidate) => candidate.kind))].sort();
  const codexPaths = observed.candidates
    .filter((candidate) => candidate.kind === 'codex')
    .map((candidate) => candidate.executablePath)
    .sort();
  const expectedApp = realpathSync(path.join(app, 'codex'));
  const appCandidate = observed.candidates.find(
    (candidate) => candidate.kind === 'codex' && candidate.executablePath === expectedApp
  );
  const expectedCandidates = [
    ...['opencode', 'codex', 'claude', 'pi'].map((name) => ({
      kind: name,
      path: realpathSync(path.join(bin1, name)),
      source: 'path'
    })),
    { kind: 'codex', path: realpathSync(path.join(bin2, 'codex')), source: 'path' },
    { kind: 'codex', path: expectedApp, source: 'mac_app_bundle' }
  ];
  const candidateKey = (entry) => `${entry.kind}\0${entry.path}\0${entry.source}`;
  const observedCandidates = observed.candidates
    .map((entry) => ({ kind: entry.kind, path: entry.executablePath, source: entry.source }))
    .sort((left, right) => candidateKey(left).localeCompare(candidateKey(right)));
  const expectedCandidateSet = expectedCandidates
    .sort((left, right) => candidateKey(left).localeCompare(candidateKey(right)));
  const candidateSetMatches =
    JSON.stringify(observedCandidates) === JSON.stringify(expectedCandidateSet);

  const sparseBin = path.join(base, 'sparse-bin');
  mkdirSync(sparseBin, { recursive: true, mode: 0o700 });
  const sparseOpenCode = path.join(sparseBin, 'opencode');
  fake(sparseOpenCode);
  let sparseShellLookups = 0;
  const sparse = new LocalRuntimeDiscovery({
    platform: 'darwin',
    env: { PATH: sparseBin, HOME: base },
    homeDirectory: base,
    projectDirectory: path.join(base, 'not-a-project'),
    knownLocations: [],
    knownFiles: [],
    loginShellResolver: async () => {
      sparseShellLookups += 1;
      return { paths: {}, attempted: false };
    }
  }).discover();
  const partial = new LocalRuntimeDiscovery({
    platform: 'darwin',
    env: { PATH: sparseBin, HOME: base },
    homeDirectory: base,
    projectDirectory: path.join(base, 'not-a-project'),
    knownLocations: [],
    knownFiles: [],
    loginShellResolver: async () => ({ paths: {}, failed: true, attempted: true })
  }).discover();
  const emptyBin = path.join(base, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true, mode: 0o700 });
  const failed = new LocalRuntimeDiscovery({
    platform: 'darwin',
    env: { PATH: emptyBin, HOME: base },
    homeDirectory: base,
    projectDirectory: path.join(base, 'not-a-project'),
    knownLocations: [],
    knownFiles: [],
    loginShellResolver: async () => ({ paths: {}, failed: true, attempted: true })
  }).discover();
  const [sparseResult, partialResult, failedResult] = await Promise.all([sparse, partial, failed]);
  const sparsePath = realpathSync(sparseOpenCode);
  const sparseCandidate = sparseResult.candidates[0];

  result.discovery = {
    status: observed.status,
    candidateCount: observed.candidates.length,
    kinds,
    codexCandidates: codexPaths.length,
    codexDistinctPaths: new Set(codexPaths).size,
    symlinkAliasDeduped: observed.candidates.filter((candidate) => candidate.kind === 'codex').length === 3,
    versions: observed.candidates.map((candidate) => candidate.version),
    loginShellLookups: shellLookups,
    executed: existsSync(marker),
    appBundle: {
      expectedPath: expectedApp,
      found: appCandidate !== undefined,
      path: appCandidate?.executablePath ?? null,
      source: appCandidate?.source ?? null
    },
    expectedCandidates: expectedCandidateSet,
    observedCandidates,
    candidateSetMatches,
    sparse: {
      status: sparseResult.status,
      candidateCount: sparseResult.candidates.length,
      candidatePath: sparseCandidate?.executablePath ?? null,
      candidateSource: sparseCandidate?.source ?? null,
      shellLookups: sparseShellLookups
    },
    partial: {
      status: partialResult.status,
      reasonCode: partialResult.reasonCode ?? null,
      candidateCount: partialResult.candidates.length,
      candidatePath: partialResult.candidates[0]?.executablePath ?? null
    },
    error: {
      status: failedResult.status,
      reasonCode: failedResult.reasonCode ?? null,
      candidateCount: failedResult.candidates.length
    }
  };
  if (
    kinds.join(',') !== 'claude,codex,opencode,pi' ||
    codexPaths.length !== 3 ||
    new Set(codexPaths).size !== 3 ||
    shellLookups !== 0 ||
    existsSync(marker) ||
    observed.candidates.some((candidate) => candidate.version !== null) ||
    observed.candidates.length !== 6 ||
    !candidateSetMatches ||
    appCandidate?.source !== 'mac_app_bundle' ||
    appCandidate?.executablePath !== expectedApp ||
    sparseResult.status !== 'complete' ||
    sparseResult.candidates.length !== 1 ||
    sparseCandidate?.executablePath !== sparsePath ||
    sparseCandidate?.source !== 'path' ||
    partialResult.status !== 'partial' ||
    partialResult.reasonCode !== 'login_shell_unavailable' ||
    partialResult.candidates.length !== 1 ||
    partialResult.candidates[0]?.executablePath !== sparsePath ||
    failedResult.status !== 'error' ||
    failedResult.reasonCode !== 'login_shell_unavailable' ||
    failedResult.candidates.length !== 0
  ) {
    throw new Error('discovery fixture did not preserve trusted/sparse/failure candidates');
  }
}

async function registrationRun() {
  const base = path.join(root, 'registration');
  const workspaces = [path.join(base, 'a'), path.join(base, 'b')];
  const executables = [];
  for (const directory of workspaces) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, 'opencode');
    copyFileSync(fixtureOpencode, target);
    chmodSync(target, 0o755);
    executables.push(target);
  }
  mkdirSync(path.join(base, 'data'), { recursive: true, mode: 0o700 });
  const db = new Database(path.join(base, 'runtime.sqlite'));
  applyMigrations(db);
  const module = createRuntimeModule({
    database: db,
    dataRoot: path.join(base, 'data'),
    probeVersion: async () => 'v2.2.7',
    secretReader: { async read() { throw new Error('unused'); } },
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });
  try {
    const first = await module.installations.register({ executablePath: executables[0], kind: 'opencode' });
    const second = await module.installations.register({ executablePath: executables[1], kind: 'opencode' });
    const describedFirst = await module.installations.describe(first.runtimeId);
    const describedSecond = await module.installations.describe(second.runtimeId);
    const listed = await module.installations.list();
    const expectedFirst = path.resolve(executables[0]);
    const expectedSecond = path.resolve(executables[1]);
    const listedFirst = listed.find((entry) => entry.runtimeId === first.runtimeId);
    const listedSecond = listed.find((entry) => entry.runtimeId === second.runtimeId);
    result.registration = {
      basenameShared: path.basename(executables[0]) === path.basename(executables[1]),
      runtimeIdsDistinct: first.runtimeId !== second.runtimeId,
      firstPath: describedFirst.executablePath,
      secondPath: describedSecond.executablePath,
      expectedFirstPath: expectedFirst,
      expectedSecondPath: expectedSecond,
      listed: listed.length,
      listedPaths: listed.map((entry) => entry.executablePath).sort(),
      listedFirstPath: listedFirst?.executablePath ?? null,
      listedSecondPath: listedSecond?.executablePath ?? null,
      versions: [first.version, second.version]
    };
    if (
      !result.registration.basenameShared ||
      !result.registration.runtimeIdsDistinct ||
      describedFirst.executablePath !== expectedFirst ||
      describedSecond.executablePath !== expectedSecond ||
      listedFirst?.executablePath !== expectedFirst ||
      listedSecond?.executablePath !== expectedSecond ||
      listed.length !== 2
    ) {
      throw new Error('same-name installation registration merged or mismatched');
    }
  } finally {
    await module.close();
    db.close();
  }
}

async function factoryRun() {
  const noDb = createRuntimeModule();
  result.factory = {
    contract: WORKBENCH_CONTRACT_VERSION,
    registry: noDb.registry.list().length,
    availability: noDb.availability,
    close: typeof noDb.close
  };
  await noDb.close();
}

try {
  if (fixtureOpencode) await opencodeRun();
  if (fixtureCodex) await codexRun();
  if (fixtureMcp) await mcpRun();
  await mcpEarlyExitRun();
  await closeRejectionRun();
  await closeTimeoutRun();
  await securityRun();
  await discoveryRun();
  await registrationRun();
  await factoryRun();
  writeFileSync(path.join(root, 'host-result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result));
} catch (error) {
  result.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  writeFileSync(path.join(root, 'host-result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.error(result.error);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}

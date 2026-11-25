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
    if (
      duplicate.operationId !== started.operationId ||
      duplicate.executionId !== started.executionId
    ) {
      throw new Error('duplicate opencode operation changed identity');
    }
    await wait(200);
    const statePath = path.join(dataRoot, 'opencode-fixture-state.json');
    const fixtureState = JSON.parse(readFileSync(statePath, 'utf8'));
    if (fixtureState.prompts !== 1) {
      throw new Error(`opencode prompts ${fixtureState.prompts}`);
    }
    const childPid = fixtureState.pid;
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    });
    await module.close();
    const gone = await waitGone([childPid]);
    const sentinelAlive = pidAlive(sentinel.pid);
    sentinel.kill('SIGKILL');
    await waitGone([sentinel.pid]);
    result.opencode = {
      migrations,
      runtimeId: installation.runtimeId,
      operationId: request.operationId,
      executionId: started.executionId,
      state: snapshot.state,
      lastEventSequence: snapshot.lastEventSequence,
      reply: events
        .filter((event) => event.kind === 'reply.delta')
        .map((event) => String(event.data.delta ?? ''))
        .join(''),
      terminal: events.filter((event) => event.kind === 'terminal').length,
      duplicateSameIdentity: true,
      nativePrompts: fixtureState.prompts,
      nativeSessions: fixtureState.sessions,
      nativeSessionId: snapshot.nativeSessionRef?.sessionId ?? null,
      childPid,
      childGone: gone,
      sentinelPid: sentinel.pid,
      sentinelStillAlive: sentinelAlive,
      contract: snapshot.contractVersion === WORKBENCH_CONTRACT_VERSION
    };
    if (snapshot.state !== 'succeeded' || !gone || !sentinelAlive || typeof snapshot.nativeSessionRef?.sessionId !== 'string') {
      throw new Error('opencode journey did not succeed/close cleanly');
    }
  } finally {
    await module.close().catch(() => undefined);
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
    const duplicate = await module.executions.start(request);
    if (
      duplicate.operationId !== started.operationId ||
      duplicate.executionId !== started.executionId
    ) {
      throw new Error('duplicate codex operation changed identity');
    }
    await wait(300);
    const stateFiles = [
      path.join(dataRoot, 'codex-fixture-state.jsonl'),
      path.join(workspace, 'codex-fixture-state.jsonl')
    ].filter((file) => existsSync(file));
    const lines = stateFiles.flatMap((file) =>
      readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    );
    const pids = [...new Set(lines.map((line) => line.pid))];
    const turns = lines.filter((line) => line.method === 'turn/start').length;
    if (turns !== 1) throw new Error(`codex turns ${turns}`);
    const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    });
    await module.close();
    const gone = await waitGone(pids);
    const sentinelAlive = pidAlive(sentinel.pid);
    sentinel.kill('SIGKILL');
    await waitGone([sentinel.pid]);
    result.codex = {
      migrations,
      runtimeId: installation.runtimeId,
      operationId: request.operationId,
      executionId: started.executionId,
      state: snapshot.state,
      lastEventSequence: snapshot.lastEventSequence,
      reply: events
        .filter((event) => event.kind === 'reply.delta')
        .map((event) => String(event.data.delta ?? ''))
        .join(''),
      terminal: events.filter((event) => event.kind === 'terminal').length,
      duplicateSameIdentity: true,
      nativeTurns: turns,
      nativeChildren: pids.length,
      nativeSessionId: snapshot.nativeSessionRef?.sessionId ?? null,
      childPids: pids,
      childGone: gone,
      sentinelPid: sentinel.pid,
      sentinelStillAlive: sentinelAlive,
      contract: snapshot.contractVersion === WORKBENCH_CONTRACT_VERSION
    };
    if (snapshot.state !== 'succeeded' || !gone || !sentinelAlive || typeof snapshot.nativeSessionRef?.sessionId !== 'string') {
      throw new Error('codex journey did not succeed/close cleanly');
    }
  } finally {
    await module.close().catch(() => undefined);
    db.close();
  }
}

async function mcpRun() {
  const base = path.join(root, 'mcp');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const launcher = new URL('./mcp-stdio-launcher.js', import.meta.resolve('@workbench/runtime'));
  const installedLauncher = realpathSync(launcher.pathname);
  const observerPath = path.join(path.dirname(installedLauncher), 'macos-process-observer');
  const selfTest = spawnSync(observerPath, ['--self-test'], { encoding: 'utf8', env: {}, timeout: 5000 });
  const selfObservation = spawnSync(observerPath, ['--pid', String(process.pid)], { encoding: 'utf8', env: {}, timeout: 5000 });
  const summaryPath = path.join(base, 'target.json');
  const stateDir = path.join(base, 'state');
  const descriptorPath = path.join(base, 'descriptor.json');
  const descriptor = {
    schema: 'workbench.runtime-mcp-descriptor-v1',
    command: [process.execPath, fixtureMcp, '--summary', summaryPath, '--tail', 's1-tail'],
    cwd: base,
    baseEnv: ['PATH', 'HOME'],
    literalEnv: { MCP_LITERAL: 'literal-not-expanded' },
    secretSlots: { MCP_SECRET: 'S1_MCP_SECRET' }
  };
  const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
  writeFileSync(descriptorPath, bytes, { mode: 0o600 });
  const digest = createHash('sha256').update(bytes).digest('hex');
  const child = spawn(process.execPath, [
    launcher.pathname,
    '--descriptor', descriptorPath,
    '--digest', digest,
    '--size', String(bytes.length),
    '--state-dir', stateDir,
    '--name', 's1-owned-mcp'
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
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const deadline = Date.now() + 5000;
  while (!existsSync(summaryPath) && Date.now() < deadline) await wait(25);
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  child.stdin.end();
  const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const stateFile = existsSync(stateDir)
    ? readFileSync(path.join(stateDir, readdirSync(stateDir).find((name) => name.endsWith('.json'))), 'utf8')
    : '{}';
  const state = JSON.parse(stateFile);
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
    launcher: installedLauncher,
    observer: {
      path: observerPath,
      sha256: createHash('sha256').update(readFileSync(observerPath)).digest('hex'),
      selfTestExit: selfTest.status,
      selfTest: observerSelfTest,
      selfObservationExit: selfObservation.status,
      selfObservation: observerSelf
    },
    exit,
    stdout,
    stderrTail: stderr.slice(-400),
    target: {
      pid: summary.pid,
      literal: summary.literal,
      envNames: summary.envNames,
      secretSha256: summary.secretSha256,
      cwd: summary.cwd
    },
    state: {
      phase: state.phase,
      ownerIdentity: Boolean(state.ownerIdentity),
      wrapperIdentity: Boolean(state.wrapperIdentity),
      targetIdentity: Boolean(state.targetIdentity),
      targetPid: state.targetPid
    },
    childGone: gone
  };
  if (
    exit.code !== 0 ||
    !stdout.includes('"method":"ping"') ||
    !stdout.includes('s1-tail') ||
    summary.literal !== 'literal-not-expanded' ||
    !summary.envNames.includes('MCP_SECRET') ||
    summary.envNames.includes('S1_PARENT_ONLY') ||
    state.phase !== 'target_exit' ||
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
        throw new Error('synthetic authorization denied');
      }
    },
    streamReadyTimeoutMs: 5000
  });
  let deniedStatus = 'accepted';
  try {
    const installation = await denied.installations.register({
      executablePath: fixtureOpencode,
      kind: 'opencode'
    });
    const result = await denied.executions.start({
      operationId: randomUUID(),
      runtimeId: installation.runtimeId,
      workspaceDirectory: deniedWorkspace,
      input: { text: 'must not spawn' },
      settings: settings(randomUUID(), {
        providerId: 'opencode-go',
        modelId: 'deepseek-v4.1-flash',
        variant: 'max'
      }, { credentialIds: [randomUUID()] })
    }).catch((error) => ({ status: 'threw', reasonCode: error?.message ?? String(error) }));
    deniedStatus = result.status ?? 'unknown';
  } finally {
    await denied.close();
    deniedDb.close();
  }
  const deniedFixtureState = existsSync(path.join(deniedData, 'opencode-fixture-state.json'));

  const unsupportedBase = path.join(root, 'security-unsupported');
  const unsupportedWorkspace = path.join(unsupportedBase, 'workspace');
  const unsupportedData = path.join(unsupportedBase, 'data');
  const unsupportedHome = path.join(unsupportedBase, 'home');
  mkdirSync(unsupportedWorkspace, { recursive: true, mode: 0o700 });
  mkdirSync(unsupportedData, { recursive: true, mode: 0o700 });
  mkdirSync(unsupportedHome, { recursive: true, mode: 0o700 });
  const unsupportedDb = new Database(path.join(unsupportedBase, 'runtime.sqlite'));
  applyMigrations(unsupportedDb);
  const unsupported = createRuntimeModule({
    database: unsupportedDb,
    dataRoot: unsupportedData,
    codexHomeDirectory: unsupportedHome,
    probeVersion: async () => 'v0.170.0',
    secretReader: { async read() { throw new Error('unused'); } },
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
  ].filter((file) => existsSync(file));
  result.security = {
    denied: {
      status: deniedStatus,
      authorizationCalls,
      secretReads,
      fixtureState: deniedFixtureState
    },
    unsupported: {
      status: unsupportedResult?.status,
      reasonCode: unsupportedResult?.reasonCode,
      codexTurns: codexStateFiles.length
    }
  };
  if (
    deniedFixtureState ||
    secretReads !== 0 ||
    authorizationCalls === 0 ||
    unsupportedResult?.status !== 'rejected' ||
    unsupportedResult?.reasonCode !== 'codex_resources_unsupported' ||
    codexStateFiles.length !== 0
  ) {
    throw new Error('security fixture failed');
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
  result.discovery = {
    status: observed.status,
    candidateCount: observed.candidates.length,
    kinds,
    codexCandidates: codexPaths.length,
    codexDistinctPaths: new Set(codexPaths).size,
    symlinkAliasDeduped: observed.candidates.filter((candidate) => candidate.kind === 'codex').length === 3,
    versions: observed.candidates.map((candidate) => candidate.version),
    loginShellLookups: shellLookups,
    executed: existsSync(marker)
  };
  if (
    kinds.join(',') !== 'claude,codex,opencode,pi' ||
    codexPaths.length !== 3 ||
    new Set(codexPaths).size !== 3 ||
    shellLookups !== 0 ||
    existsSync(marker) ||
    observed.candidates.some((candidate) => candidate.version !== null)
  ) {
    throw new Error('discovery fixture failed');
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
    result.registration = {
      basenameShared: path.basename(executables[0]) === path.basename(executables[1]),
      runtimeIdsDistinct: first.runtimeId !== second.runtimeId,
      firstPath: describedFirst.executablePath,
      secondPath: describedSecond.executablePath,
      listed: listed.length,
      versions: [first.version, second.version]
    };
    if (
      !result.registration.basenameShared ||
      !result.registration.runtimeIdsDistinct ||
      describedFirst.executablePath !== first.executablePath ||
      describedSecond.executablePath !== second.executablePath ||
      listed.filter((entry) => entry.runtimeId === first.runtimeId || entry.runtimeId === second.runtimeId).length !== 2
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

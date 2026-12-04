#!/usr/bin/env node
// Package-external OAR-3 host verification. Imports ONLY the installed
// @workbench/runtime package (zero repo source, Chat, Catalog, Web, or real accounts)
// and drives real synthetic CLI subprocesses (Codex app-server + Claude FIFO
// stream-json + stdio/http MCP + serveMcpTools skills).
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

import {
  DenyAllRuntimeAuthorizer,
  LocalOwnerRuntimeAuthorizer,
  LocalRuntimeDiscovery,
  RuntimeModuleError,
  WORKBENCH_CONTRACT_VERSION,
  createRuntimeModule,
  resolvePreferredRuntimeInstallation,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage
} from '@workbench/runtime';

const argv = process.argv.slice(2);
function arg(name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}
const fixtureCodex = arg('--codex');
const fixtureClaude = arg('--claude');
const fixturePi = arg('--pi');
const fixtureMcp = arg('--mcp');
const root = arg('--root') ?? mkdtempSync(path.join(tmpdir(), 'workbench-oar3-host-'));
mkdirSync(root, { recursive: true, mode: 0o700 });

const isolatedTmpDir = process.env.TMPDIR ?? tmpdir();
const initialTmpEntries = new Set(existsSync(isolatedTmpDir) ? readdirSync(isolatedTmpDir) : []);

const result = {
  schema: 'workbench.runtime-package/oar-3-host/1',
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  root,
  discovery: null,
  versionFloor: null,
  codexJourney: null,
  claudeResourcesJourney: null,
  piStatusJourney: null,
  observer: null,
  securityDenied: null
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
          // keep original error
        }
        throw error;
      }
    };
  }
  close() {
    this.#db.close();
  }
}

function openDatabase(file) {
  const db = new Database(file);
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return { db, migrations: runtimeMigrations.length };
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

function spawnSentinel() {
  return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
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

async function discoveryAndVersionFloorRun() {
  const base = path.join(root, 'discovery');
  const binDir = path.join(base, 'bin');
  const projectDir = path.join(base, 'project');
  const dataRoot = path.join(base, 'data');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(projectDir, '.git'), 'gitdir: /dev/null\n');

  const execMarker = path.join(base, 'must-not-run.txt');
  const writeProbeGuard = (filePath) => {
    writeFileSync(
      filePath,
      `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(execMarker)}, 'ran');\n`,
      { mode: 0o755 }
    );
    chmodSync(filePath, 0o755);
  };
  const codexBin = path.join(binDir, 'codex');
  const claudeBin = path.join(binDir, 'claude');
  const projectCodex = path.join(projectDir, 'codex');
  writeProbeGuard(codexBin);
  writeProbeGuard(claudeBin);
  writeProbeGuard(projectCodex);

  const discovery = new LocalRuntimeDiscovery({
    env: { PATH: `${binDir}:${projectDir}`, HOME: base },
    homeDirectory: base,
    projectDirectory: projectDir,
    knownLocations: [],
    knownFiles: [],
    loginShellResolver: async () => ({ paths: {} })
  });
  const discovered = await discovery.discover();
  const discoveredKinds = discovered.candidates.map((c) => c.kind).sort();
  if (
    discovered.status !== 'complete' ||
    existsSync(execMarker) ||
    !discoveredKinds.includes('codex') ||
    !discoveredKinds.includes('claude') ||
    discovered.candidates.some(
      (c) =>
        c.version !== null ||
        c.adapter.status !== 'available' ||
        typeof c.brand?.name !== 'string' ||
        c.brand.name.length === 0
    ) ||
    discovered.candidates.some((c) => c.executablePath === realpathSync(projectCodex))
  ) {
    throw new Error(`Discovery invariants failed: ${JSON.stringify(discovered)}`);
  }
  result.discovery = {
    status: discovered.status,
    kinds: discoveredKinds,
    executedDuringDiscovery: existsSync(execMarker)
  };

  // Version floor enforcement on an outdated OpenCode binary (1.0.0 < 1.18.30 hard floor)
  const oldOpencode = path.join(base, 'old-opencode');
  writeFileSync(
    oldOpencode,
    `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a.includes('--version') || a.includes('-v')) { console.log('1.0.0'); process.exit(0); }\nif (a.includes('--help')) { console.log('OpenCode command line interface'); process.exit(0); }\nprocess.exit(0);\n`,
    { mode: 0o755 }
  );
  chmodSync(oldOpencode, 0o755);

  const { db } = openDatabase(path.join(base, 'runtime.sqlite'));
  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    secretReader: {
      async read(_ctx, credentialId) {
        return { credentialId, version: 1, value: 'unused' };
      }
    }
  });
  try {
    const outdated = await runtime.installations.register({
      executablePath: oldOpencode,
      kind: 'opencode'
    });
    if (
      outdated.capabilities.execution?.status !== 'unsupported' ||
      outdated.capabilities.execution?.reasonCode !== 'opencode_version_unsupported'
    ) {
      throw new Error(
        `Expected outdated OpenCode capabilities to be opencode_version_unsupported, got ${JSON.stringify(outdated.capabilities)}`
      );
    }
    let blockedReason = null;
    const versionScopeId = randomUUID();
    try {
      await runtime.nativeSessions.prepare({
        runtimeId: outdated.runtimeId,
        scopeId: versionScopeId,
        workspaceDirectory: projectDir,
        settings: {
          roleRevision: 1,
          scopeId: versionScopeId,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
    } catch (error) {
      blockedReason = error instanceof RuntimeModuleError ? error.reasonCode : String(error);
    }
    if (blockedReason !== 'opencode_version_unsupported') {
      throw new Error(`Expected outdated OpenCode prepare to fail with opencode_version_unsupported, got ${blockedReason}`);
    }
    result.versionFloor = {
      visibleWithUnsupportedCapability: true,
      prepareBlockedReason: blockedReason
    };
  } finally {
    await runtime.close();
    db.close();
  }
}

async function codexFullJourneyRun() {
  const base = path.join(root, 'codex-journey');
  const workspace = path.join(base, 'workspace');
  const dataRoot = path.join(base, 'data');
  const codexHome = path.join(base, 'codex-home');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });

  const { db, migrations } = openDatabase(path.join(base, 'runtime.sqlite'));
  const scopeId = randomUUID();
  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    codexHomeDirectory: codexHome,
    secretReader: {
      async read(_ctx, credentialId) {
        return { credentialId, version: 1, value: 'unused' };
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });

  const sentinel = spawnSentinel();
  let closed = false;
  try {
    const codex = await runtime.installations.register({
      executablePath: fixtureCodex,
      kind: 'codex'
    });
    if (codex.capabilities.execution?.status !== 'supported') {
      throw new Error(`Codex execution capability not supported: ${JSON.stringify(codex.capabilities)}`);
    }

    // 1. nativeStatus.inspect + planLogin + models.inspect
    const nativeStatus = await runtime.nativeStatus.inspect({ runtimeId: codex.runtimeId });
    const loginPlan = await runtime.nativeStatus.planLogin({ runtimeId: codex.runtimeId });
    const modelInspection = await runtime.models.inspect({
      runtimeId: codex.runtimeId,
      workspaceDirectory: workspace,
      scopeId
    });
    if (
      nativeStatus.models.length === 0 ||
      !loginPlan.display.includes('login') ||
      modelInspection.status !== 'observed'
    ) {
      throw new Error(
        `Status/login/models failed: ${JSON.stringify({ nativeStatus, loginPlan, modelInspection })}`
      );
    }

    // 2. executions.start + streaming events + observe
    const op1 = randomUUID();
    const started1 = await runtime.executions.start({
      operationId: op1,
      runtimeId: codex.runtimeId,
      workspaceDirectory: workspace,
      input: { text: 'packed codex turn 1' },
      settings: {
        roleRevision: 1,
        scopeId,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5', variant: 'high' },
        instructions: ['Packed Codex role instruction.'],
        skills: [],
        mcp: []
      }
    });
    if (started1.status !== 'accepted' || !started1.executionId) {
      throw new Error(`Codex start1 not accepted: ${JSON.stringify(started1)}`);
    }
    const snap1 = await waitFor(async () => {
      const s = await runtime.executions.observe(started1.executionId);
      return ['succeeded', 'failed', 'interrupted', 'unknown'].includes(s.state) ? s : undefined;
    }, 15000, 'codex turn 1 terminal');
    const events1 = await allEvents(runtime, started1.executionId);
    const reply1 = events1
      .filter((e) => e.kind === 'reply.delta')
      .map((e) => String(e.data.delta ?? ''))
      .join('');
    if (snap1.state !== 'succeeded' || reply1 !== 'packed codex reply') {
      throw new Error(`Unexpected turn 1 outcome: state=${snap1.state}, reply=${reply1}`);
    }

    // 3. summarizeUsage: proves MAX(sequence) deduplication + totalTokens = input + output
    const usage = await runtime.executions.summarizeUsage({ runtimeId: codex.runtimeId, days: 7 });
    if (
      usage.totals.executions !== 1 ||
      usage.totals.succeeded !== 1 ||
      usage.totals.inputTokens !== 250 ||
      usage.totals.outputTokens !== 80 ||
      usage.totals.reasoningTokens !== 30 ||
      usage.totals.cacheReadTokens !== 50 ||
      usage.totals.cacheWriteTokens !== 10 ||
      usage.totals.totalTokens !== 330 ||
      Math.abs((usage.totals.cacheHitRate ?? -1) - 0.2) > 1e-6 ||
      usage.daily.length !== 7 ||
      usage.byScope.length !== 1 ||
      usage.byScope[0].scopeId !== scopeId
    ) {
      throw new Error(`summarizeUsage mismatch: ${JSON.stringify(usage)}`);
    }

    // 3b. preferences & summarizeKindUsage across brand
    await runtime.installations.setPreferred('codex', codex.runtimeId);
    const prefs = await runtime.installations.getPreferences();
    const resolvedPref = resolvePreferredRuntimeInstallation('codex', [codex], prefs.codex);
    const kindUsage = await runtime.executions.summarizeKindUsage({ kind: 'codex', days: 7 });
    if (
      prefs.codex !== codex.runtimeId ||
      resolvedPref?.runtimeId !== codex.runtimeId ||
      kindUsage.kind !== 'codex' ||
      kindUsage.totals.totalTokens !== 330
    ) {
      throw new Error(
        `preferences/summarizeKindUsage mismatch: ${JSON.stringify({ prefs, kindUsage })}`
      );
    }

    // 4. interrupt() on an active turn
    const started2 = await runtime.executions.start({
      operationId: randomUUID(),
      runtimeId: codex.runtimeId,
      nativeSessionRef: snap1.nativeSessionRef,
      workspaceDirectory: workspace,
      input: { text: 'hang-for-interrupt' },
      settings: {
        roleRevision: 1,
        scopeId,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5', variant: 'high' },
        instructions: ['Packed Codex role instruction.'],
        skills: [],
        mcp: []
      }
    });
    if (started2.status !== 'accepted' || !started2.executionId) {
      throw new Error(`Codex start2 not accepted: ${JSON.stringify(started2)}`);
    }
    await waitFor(async () => {
      const s = await runtime.executions.observe(started2.executionId);
      return s.state === 'running' ? s : undefined;
    }, 5000, 'codex turn 2 running');
    const stopReceipt = await runtime.executions.interrupt(started2.executionId, randomUUID());
    const snap2 = await waitFor(async () => {
      const s = await runtime.executions.observe(started2.executionId);
      return ['interrupted', 'failed', 'succeeded'].includes(s.state) ? s : undefined;
    }, 10000, 'codex turn 2 interrupted');
    if (snap2.state !== 'interrupted') {
      throw new Error(`Expected interrupted turn 2, got ${JSON.stringify({ stopReceipt, snap2 })}`);
    }

    await runtime.close();
    closed = true;

    const statePath = path.join(workspace, 'codex-fixture-state.jsonl');
    const stateLines = existsSync(statePath)
      ? readFileSync(statePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const childPids = [...new Set(stateLines.map((l) => l.pid))];
    const childrenGone = await waitGone(childPids);
    const sentinelStillAlive = pidAlive(sentinel.pid);
    if (!childrenGone || !sentinelStillAlive || childPids.length === 0) {
      throw new Error(`Codex cleanup invariant failed: childPids=${childPids}, childrenGone=${childrenGone}, sentinel=${sentinelStillAlive}`);
    }

    result.codexJourney = {
      migrations,
      runtimeId: codex.runtimeId,
      contractVersion: snap1.contractVersion === WORKBENCH_CONTRACT_VERSION,
      reply1,
      usageTotals: usage.totals,
      turn2State: snap2.state,
      stopStatus: stopReceipt.status,
      childPids,
      childrenGone,
      sentinelStillAlive
    };
  } finally {
    sentinel.kill('SIGKILL');
    await waitGone([sentinel.pid]).catch(() => undefined);
    if (!closed) await runtime.close().catch(() => undefined);
    db.close();
  }
}

async function claudeResourcesJourneyRun() {
  const base = path.join(root, 'claude-resources');
  const workspace = path.join(base, 'workspace');
  const dataRoot = path.join(base, 'data');
  const claudeConfig = path.join(base, 'claude-config');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(claudeConfig, { recursive: true, mode: 0o700 });

  const { db } = openDatabase(path.join(base, 'runtime.sqlite'));
  const scopeId = randomUUID();
  const skillId = randomUUID();
  const httpMcpId = randomUUID();
  const stdioMcpId = randomUUID();
  const mcpCredId = randomUUID();

  const skillPkg = validateSkillPackage({
    format: 'workbench-skill-v1',
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        content: '---\nname: packed-skill\ndescription: Packed role skill served via serveMcpTools.\n---\n# Packed Skill\nRead on demand.\n'
      },
      {
        path: 'notes/extra.md',
        encoding: 'utf8',
        content: 'auxiliary file body\n'
      }
    ]
  });
  const httpMcpDef = validateMcpDefinition({
    format: 'workbench-mcp-v1',
    transport: 'http',
    url: 'https://mcp.example.invalid/packed',
    headers: {
      Authorization: { kind: 'secret', credentialId: mcpCredId }
    },
    enabled: true
  });
  const stdioMcpDef = validateMcpDefinition({
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    command: [process.execPath, fixtureMcp],
    enabled: true
  });

  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    claudeConfigDirectory: claudeConfig,
    secretReader: {
      async read(_ctx, credentialId) {
        return { credentialId, version: 1, value: 'Bearer packed-fifo-secret-value-12345' };
      }
    },
    resourceReader: {
      async read(_ctx, selection) {
        return {
          skills: selection.skills.map((pin) => ({
            pin,
            package: {
              format: 'workbench-skill-v1',
              files: skillPkg.files.map((file) => ({
                path: file.path,
                encoding: 'utf8',
                content: file.content
              }))
            }
          })),
          mcp: selection.mcp.map((pin) => ({
            pin,
            definition: pin.resourceId === httpMcpId ? httpMcpDef : stdioMcpDef
          }))
        };
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });

  let closed = false;
  try {
    const claude = await runtime.installations.register({
      executablePath: fixtureClaude,
      kind: 'claude'
    });
    const prep = await runtime.nativeSessions.prepare({
      runtimeId: claude.runtimeId,
      scopeId,
      workspaceDirectory: workspace,
      settings: {
        roleRevision: 1,
        scopeId,
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        instructions: ['Packed Claude role with MCP + on-demand skill.'],
        skills: [
          {
            name: 'packed-skill',
            resourceId: skillId,
            revision: 1,
            digest: skillPkg.manifest.packageHash
          }
        ],
        mcp: [
          {
            name: 'packed-http-mcp',
            transport: 'http',
            resourceId: httpMcpId,
            revision: 1,
            digest: httpMcpDef.digest,
            credentialIds: [mcpCredId],
            enabled: true
          },
          {
            name: 'packed-stdio-mcp',
            transport: 'stdio',
            resourceId: stdioMcpId,
            revision: 1,
            digest: stdioMcpDef.digest,
            credentialIds: [],
            enabled: true
          }
        ]
      }
    });
    if (
      !Array.isArray(prep.resources) ||
      prep.resources.length !== 3 ||
      prep.resources.some((r) => r.status !== 'not_reported' || r.observed !== false || r.verified !== true)
    ) {
      throw new Error(`Expected prepare resources not_reported, got ${JSON.stringify(prep.resources)}`);
    }

    const session = await runtime.nativeSessions.createSession({
      preparationId: prep.preparationId
    });
    const markerPath = path.join(workspace, 'claude-fixture-marker.json');
    const marker = await waitFor(
      () => (existsSync(markerPath) ? JSON.parse(readFileSync(markerPath, 'utf8')) : undefined),
      5000,
      'claude fixture startup marker'
    );
    const liveResources = await runtime.nativeSessions.getPreparationResources(prep.preparationId);

    if (
      marker.mcpIsFifo !== true ||
      marker.hasSkillServer !== true ||
      marker.hasRoleHttpMcp !== true ||
      marker.hasRoleStdioMcp !== true ||
      marker.hasHttpAuthHeader !== true
    ) {
      throw new Error(`Claude FIFO/MCP/skill marker failed: ${JSON.stringify(marker)}`);
    }
    const skillRes = liveResources.resources.find((r) => r.name === 'packed-skill');
    const httpRes = liveResources.resources.find((r) => r.name === 'packed-http-mcp');
    const stdioRes = liveResources.resources.find((r) => r.name === 'packed-stdio-mcp');
    if (
      liveResources.status !== 'unverified' ||
      liveResources.verified !== true ||
      liveResources.resources.length !== 3 ||
      skillRes?.status !== 'available' ||
      skillRes?.observed !== true ||
      httpRes?.status !== 'not_reported' ||
      httpRes?.observed !== false ||
      stdioRes?.status !== 'not_reported' ||
      stdioRes?.observed !== false
    ) {
      throw new Error(`getPreparationResources live status failed: ${JSON.stringify(liveResources)}`);
    }

    const started = await runtime.executions.start({
      operationId: randomUUID(),
      runtimeId: claude.runtimeId,
      nativeSessionRef: { runtimeId: claude.runtimeId, sessionId: session.nativeSessionId },
      workspaceDirectory: workspace,
      input: { text: 'run claude with skills and mcp' },
      settings: {
        roleRevision: 1,
        scopeId,
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        instructions: ['Packed Claude role with MCP + on-demand skill.'],
        skills: [
          {
            name: 'packed-skill',
            resourceId: skillId,
            revision: 1,
            digest: skillPkg.manifest.packageHash
          }
        ],
        mcp: [
          {
            name: 'packed-http-mcp',
            transport: 'http',
            resourceId: httpMcpId,
            revision: 1,
            digest: httpMcpDef.digest,
            credentialIds: [mcpCredId],
            enabled: true
          },
          {
            name: 'packed-stdio-mcp',
            transport: 'stdio',
            resourceId: stdioMcpId,
            revision: 1,
            digest: stdioMcpDef.digest,
            credentialIds: [],
            enabled: true
          }
        ]
      }
    });
    if (started.status !== 'accepted' || !started.executionId) {
      throw new Error(`Claude start not accepted: ${JSON.stringify(started)}`);
    }
    const snap = await waitFor(async () => {
      const s = await runtime.executions.observe(started.executionId);
      return ['succeeded', 'failed', 'interrupted', 'unknown'].includes(s.state) ? s : undefined;
    }, 15000, 'claude terminal');
    const events = await allEvents(runtime, started.executionId);
    const reply = events
      .filter((e) => e.kind === 'reply.delta')
      .map((e) => String(e.data.delta ?? ''))
      .join('');
    if (snap.state !== 'succeeded' || reply !== 'packed claude reply') {
      throw new Error(
        `Claude execution failed: snap=${JSON.stringify(snap)}, events=${JSON.stringify(events)}, reply=${reply}`
      );
    }
    const postTurnMarker = JSON.parse(readFileSync(markerPath, 'utf8'));
    if (postTurnMarker.skillReadOk !== true) {
      throw new Error(`Expected on-demand serveMcpTools skill read to succeed: ${JSON.stringify(postTurnMarker)}`);
    }

    await runtime.close();
    closed = true;
    const childGone = await waitGone([marker.pid]);
    if (!childGone) {
      throw new Error(`Claude fixture child PID ${marker.pid} still alive after close()`);
    }

    // Secret must never be persisted to SQLite.
    const rawDb = readFileSync(path.join(base, 'runtime.sqlite'), 'utf8');
    if (rawDb.includes('packed-fifo-secret-value-12345')) {
      throw new Error('MCP secret leaked into runtime.sqlite');
    }

    result.claudeResourcesJourney = {
      runtimeId: claude.runtimeId,
      sessionId: session.nativeSessionId,
      mcpIsFifo: marker.mcpIsFifo,
      serverNames: marker.serverNames,
      skillReadOk: postTurnMarker.skillReadOk,
      liveResourcesStatus: liveResources.status,
      reply,
      childPid: marker.pid,
      childGone
    };
  } finally {
    if (!closed) await runtime.close().catch(() => undefined);
    db.close();
  }
}

function observerSelfTestRun() {
  if (process.platform !== 'darwin') {
    result.observer = { skipped: true, platform: process.platform };
    return;
  }
  const entryDir = path.dirname(realpathSync(new URL(import.meta.resolve('@workbench/runtime')).pathname));
  const observerPath = path.join(entryDir, 'macos-process-observer');
  const selfTest = spawnSync(observerPath, ['--self-test'], {
    encoding: 'utf8',
    env: {},
    timeout: 5000
  });
  const parsed = JSON.parse(String(selfTest.stdout ?? '').trim());
  if (selfTest.status !== 0 || parsed?.pass !== true) {
    throw new Error(`macos-process-observer self-test failed: ${selfTest.stdout} ${selfTest.stderr}`);
  }
  result.observer = {
    path: observerPath,
    sha256: createHash('sha256').update(readFileSync(observerPath)).digest('hex'),
    selfTest: parsed
  };
}

async function securityDeniedRun() {
  const base = path.join(root, 'security-denied');
  const workspace = path.join(base, 'workspace');
  const dataRoot = path.join(base, 'data');
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const { db } = openDatabase(path.join(base, 'runtime.sqlite'));
  let secretReads = 0;
  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    secretReader: {
      async read(_ctx, credentialId) {
        secretReads += 1;
        return { credentialId, version: 1, value: 'unused' };
      }
    },
    authorizer: new DenyAllRuntimeAuthorizer()
  });
  try {
    const codex = await runtime.installations.register({
      executablePath: fixtureCodex,
      kind: 'codex'
    });
    let deniedCode = null;
    try {
      await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: codex.runtimeId,
        workspaceDirectory: workspace,
        input: { text: 'must fail closed' },
        settings: {
          roleRevision: 1,
          scopeId: randomUUID(),
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
    } catch (error) {
      deniedCode = error instanceof RuntimeModuleError ? error.reasonCode : null;
    }
    let syncDeniedCode = null;
    try {
      await runtime.installations.syncDiscovered();
    } catch (error) {
      syncDeniedCode = error instanceof RuntimeModuleError ? error.reasonCode : null;
    }
    const spawnFile = path.join(workspace, 'codex-fixture-state.jsonl');
    if (
      deniedCode !== 'runtime_preparation_denied' ||
      syncDeniedCode !== 'runtime_preparation_denied' ||
      secretReads !== 0 ||
      existsSync(spawnFile)
    ) {
      throw new Error(
        `DenyAll authorizer check failed: deniedCode=${deniedCode}, syncDeniedCode=${syncDeniedCode}, secretReads=${secretReads}`
      );
    }
    result.securityDenied = {
      deniedCode,
      syncDeniedCode,
      secretReads,
      spawned: existsSync(spawnFile)
    };
  } finally {
    await runtime.close();
    db.close();
  }
}

async function piStatusJourneyRun() {
  if (!fixturePi) {
    throw new Error('Missing --pi fixture path for packed-runtime Pi journey');
  }
  const base = path.join(root, 'pi-status');
  const agentDir = path.join(base, 'pi-agent');
  const dataRoot = path.join(base, 'data');
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

  const { db } = openDatabase(path.join(base, 'runtime.sqlite'));
  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    piAgentDirectory: agentDir,
    secretReader: {
      async read() {
        throw new Error('unused');
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });

  try {
    const pi = await runtime.installations.register({
      executablePath: fixturePi,
      kind: 'pi'
    });
    if (pi.capabilities.metadata?.status !== 'supported') {
      throw new Error(`Expected packed Pi metadata supported, got: ${JSON.stringify(pi.capabilities)}`);
    }
    const status = await runtime.nativeStatus.inspect({
      runtimeId: pi.runtimeId,
      providerId: 'packed-pi'
    });
    const byKey = new Map(status.models.map((m) => [`${m.providerId}/${m.modelId}`, m]));
    const visionInput = byKey.get('packed-pi/pi-vision')?.input;
    const textInput = byKey.get('packed-pi/pi-text')?.input;
    const unknownInput = byKey.get('packed-pi/pi-unknown')?.input;
    if (
      JSON.stringify(visionInput) !== JSON.stringify(['text', 'image']) ||
      JSON.stringify(textInput) !== JSON.stringify(['text']) ||
      unknownInput !== undefined
    ) {
      throw new Error(
        `Packed Pi modality projection mismatch: vision=${JSON.stringify(visionInput)} text=${JSON.stringify(textInput)} unknown=${JSON.stringify(unknownInput)} models=${JSON.stringify(status.models)}`
      );
    }
    result.piStatusJourney = {
      runtimeId: pi.runtimeId,
      version: pi.version,
      metadataStatus: pi.capabilities.metadata.status,
      visionInput,
      textInput,
      unknownInputOmitted: unknownInput === undefined
    };
  } finally {
    await runtime.close();
    db.close();
  }
}

async function syncAndNativeUsageRun() {
  const base = path.join(root, 'sync-native-usage');
  const dataRoot = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const opencodeDir = path.join(homeDir, '.local', 'share', 'opencode');
  const walStagingDir = path.join(base, 'wal-staging');
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  mkdirSync(opencodeDir, { recursive: true, mode: 0o700 });
  mkdirSync(walStagingDir, { recursive: true, mode: 0o700 });

  // Build an isolated WAL-mode opencode.db with both checkpointed and uncheckpointed WAL rows,
  // then copy ONLY opencode.db + opencode.db-wal (NO -shm) into the writable opencodeDir to
  // prove packed tarball reads uncheckpointed WAL tokens with zero -shm creation or byte mutation.
  const nowMs = Date.now();
  const stagedDbPath = path.join(walStagingDir, 'opencode.db');
  const ocDb = new DatabaseSync(stagedDbPath);
  try {
    ocDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    const insertMsg = ocDb.prepare(
      'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
    );
    insertMsg.run(
      'msg_packed_1',
      'ses_packed_native',
      nowMs - 10_000,
      nowMs - 10_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'gpt-5',
        tokens: { total: 250, input: 100, output: 50, cache: { read: 100, write: 0 } }
      })
    );
    ocDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    insertMsg.run(
      'msg_packed_2',
      'ses_packed_native',
      nowMs - 5_000,
      nowMs - 5_000,
      JSON.stringify({
        role: 'assistant',
        providerID: 'opencode-go',
        modelID: 'gpt-5',
        tokens: { total: 150, input: 50, output: 50, cache: { read: 50, write: 0 } }
      })
    );
    copyFileSync(stagedDbPath, path.join(opencodeDir, 'opencode.db'));
    copyFileSync(`${stagedDbPath}-wal`, path.join(opencodeDir, 'opencode.db-wal'));
  } finally {
    ocDb.close();
  }

  const ocDbPath = path.join(opencodeDir, 'opencode.db');
  const ocWalPath = `${ocDbPath}-wal`;
  const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const ocDirEntriesBefore = readdirSync(opencodeDir).sort();
  if (JSON.stringify(ocDirEntriesBefore) !== JSON.stringify(['opencode.db', 'opencode.db-wal'])) {
    throw new Error(`Expected WAL-only opencodeDir without -shm, got: ${JSON.stringify(ocDirEntriesBefore)}`);
  }
  const ocDbShaBefore = sha256File(ocDbPath);
  const ocWalShaBefore = sha256File(ocWalPath);

  // RUX3-07: Verify that an ordinary host Node Worker importing the packed @workbench/runtime
  // (even with colliding workerData fields matching OpenCode SQLite scanner keys) emits ZERO
  // unexpected messages to parentPort and never opens opencode.db or creates -shm.
  const runtimeEntryUrl = import.meta.resolve('@workbench/runtime');
  const collidingHostData = {
    dbPath: ocDbPath,
    scanStartMs: 0,
    maxSnapshotBytes: 64 * 1024 * 1024
  };
  const hostWorkerImportCheck = await new Promise((resolve, reject) => {
    const messages = [];
    const w = new Worker(
      `import { parentPort, workerData } from 'node:worker_threads';
       const rt = await import(${JSON.stringify(runtimeEntryUrl)});
       parentPort.postMessage({
         hostReady: true,
         contractVersion: rt.WORKBENCH_CONTRACT_VERSION,
         seenDbPath: workerData.dbPath
       });`,
      { eval: true, workerData: collidingHostData }
    );
    w.on('message', (msg) => messages.push(msg));
    w.once('error', reject);
    w.once('exit', (exitCode) => resolve({ exitCode, messages }));
  });
  const ocDirEntriesAfterHostWorker = readdirSync(opencodeDir).sort();
  if (
    hostWorkerImportCheck.exitCode !== 0 ||
    hostWorkerImportCheck.messages.length !== 1 ||
    hostWorkerImportCheck.messages[0]?.hostReady !== true ||
    hostWorkerImportCheck.messages[0]?.contractVersion !== WORKBENCH_CONTRACT_VERSION ||
    hostWorkerImportCheck.messages[0]?.seenDbPath !== ocDbPath ||
    JSON.stringify(ocDirEntriesAfterHostWorker) !== JSON.stringify(['opencode.db', 'opencode.db-wal']) ||
    sha256File(ocDbPath) !== ocDbShaBefore ||
    sha256File(ocWalPath) !== ocWalShaBefore
  ) {
    throw new Error(
      `Host Worker import safety check (RUX3-07) failed: ${JSON.stringify({
        hostWorkerImportCheck,
        ocDirEntriesAfterHostWorker
      })}`
    );
  }

  const { db } = openDatabase(path.join(base, 'runtime.sqlite'));
  const runtime = createRuntimeModule({
    database: db,
    dataRoot,
    discovery: {
      async discover() {
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates: [
            {
              kind: 'codex',
              executablePath: fixtureCodex,
              observedPath: fixtureCodex,
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            },
            {
              kind: 'claude',
              executablePath: path.join(base, 'missing-claude'),
              observedPath: path.join(base, 'missing-claude'),
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'claude_adapter' }
            }
          ]
        };
      }
    },
    nativeHistoricalUsage: { enabled: true, homeDir, env: {} },
    secretReader: {
      async read() {
        throw new Error('unused');
      }
    },
    authorizer: new LocalOwnerRuntimeAuthorizer()
  });

  try {
    const agyLogsDir = path.join(
      homeDir,
      '.gemini',
      'antigravity-cli',
      'brain',
      'agy-packed-conv',
      '.system_generated',
      'logs'
    );
    mkdirSync(agyLogsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(agyLogsDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        status: 'DONE',
        created_at: new Date().toISOString(),
        model: 'gemini-4-neon-xhigh',
        input_tokens: 200,
        cache_read_tokens: 800,
        output_tokens: 150
      })}\n`
    );

    const syncRes = await runtime.installations.syncDiscovered({ concurrency: 2 });
    const ocUsage = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 7 });
    const ocUsage30 = await runtime.executions.summarizeKindUsage({ kind: 'opencode', days: 30 });
    const agyUsage = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 30 });
    const agyUsage7 = await runtime.executions.summarizeKindUsage({ kind: 'antigravity', days: 7 });
    const ocDirEntriesAfter = readdirSync(opencodeDir).sort();
    const ocDbShaAfter = sha256File(ocDbPath);
    const ocWalShaAfter = sha256File(ocWalPath);
    if (
      syncRes.installations.length !== 1 ||
      syncRes.installations[0].kind !== 'codex' ||
      syncRes.warnings.length !== 1 ||
      ocUsage.totals.executions !== 0 ||
      ocUsage.totals.successRate !== null ||
      ocUsage.totals.totalTokens !== 400 ||
      ocUsage30.totals.totalTokens !== 400 ||
      ocUsage.nativeUsage?.supported !== true ||
      ocUsage.nativeUsage?.sessions !== 1 ||
      ocUsage.nativeUsage?.turns !== 2 ||
      ocUsage.nativeUsage?.totalTokens !== 400 ||
      agyUsage.nativeUsage?.supported !== true ||
      agyUsage.nativeUsage?.sessions !== 1 ||
      agyUsage.nativeUsage?.turns !== 1 ||
      agyUsage.nativeUsage?.totalTokens !== 1150 ||
      agyUsage7.totals.totalTokens !== 1150 ||
      JSON.stringify(ocDirEntriesAfter) !== JSON.stringify(['opencode.db', 'opencode.db-wal']) ||
      ocDbShaAfter !== ocDbShaBefore ||
      ocWalShaAfter !== ocWalShaBefore
    ) {
      throw new Error(
        `syncAndNativeUsageRun mismatch: ${JSON.stringify({
          syncRes,
          ocUsage,
          ocUsage30,
          agyUsage,
          agyUsage7,
          ocDirEntriesAfter,
          dbUnchanged: ocDbShaAfter === ocDbShaBefore,
          walUnchanged: ocWalShaAfter === ocWalShaBefore
        })}`
      );
    }
    result.syncAndNativeUsage = {
      syncedCount: syncRes.installations.length,
      warningsCount: syncRes.warnings.length,
      hostWorkerImportSafe: {
        exitCode: hostWorkerImportCheck.exitCode,
        messageCount: hostWorkerImportCheck.messages.length,
        messages: hostWorkerImportCheck.messages
      },
      nativeUsage: ocUsage.nativeUsage,
      antigravityNativeUsage: agyUsage.nativeUsage,
      walOnlyNoShmVerified: true,
      ocDirEntriesAfter,
      dbBytesUnchanged: ocDbShaAfter === ocDbShaBefore,
      walBytesUnchanged: ocWalShaAfter === ocWalShaBefore
    };
  } finally {
    await runtime.close();
    db.close();
  }
}

function assertRuntimeTempCleanup() {
  const resultEntries = {
    inputImagesDirsChecked: [],
    tempEntriesAfterClose: []
  };
  for (const dataRootDir of [
    path.join(root, 'codex-journey', 'data'),
    path.join(root, 'claude-resources', 'data'),
    path.join(root, 'pi-status', 'data'),
    path.join(root, 'sync-native-usage', 'data'),
    path.join(root, 'security-denied', 'data')
  ]) {
    const inputImagesDir = path.join(dataRootDir, 'input-images');
    const remaining = existsSync(inputImagesDir) ? readdirSync(inputImagesDir) : [];
    if (remaining.length > 0) {
      throw new Error(
        `Runtime input-images temp directory not cleaned (${inputImagesDir}): ${JSON.stringify(remaining)}`
      );
    }
    resultEntries.inputImagesDirsChecked.push({
      dir: path.relative(root, inputImagesDir),
      exists: existsSync(inputImagesDir),
      remaining
    });
  }
  const isolatedTmp = isolatedTmpDir;
  const resolvedRoot = realpathSync(root);
  const residualTmp = existsSync(isolatedTmp)
    ? readdirSync(isolatedTmp).filter((name) => {
        const full = path.join(isolatedTmp, name);
        try {
          if (realpathSync(full) === resolvedRoot) return false;
        } catch {
          // ignore race
        }
        const isRuntimeScopedName =
          /^(?:workbench-|oar-.*-mcp-|oar-pi-rpc-)/i.test(name) || /pi.*auth/i.test(name);
        return isRuntimeScopedName || !initialTmpEntries.has(name);
      })
    : [];
  resultEntries.tempEntriesAfterClose = residualTmp;
  if (residualTmp.length > 0) {
    throw new Error(
      `Runtime left residual temporary entries in isolated TMPDIR (${isolatedTmp}): ${JSON.stringify(residualTmp)}`
    );
  }
  return resultEntries;
}

await discoveryAndVersionFloorRun();
await codexFullJourneyRun();
await claudeResourcesJourneyRun();
await piStatusJourneyRun();
await syncAndNativeUsageRun();
observerSelfTestRun();
await securityDeniedRun();
result.tempCleanup = assertRuntimeTempCleanup();

console.log(JSON.stringify(result));

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Event, Session } from '@botiverse/oar';

import {
  DefaultOarRuntimeAdapter,
  LocalOwnerRuntimeAuthorizer,
  RUNTIME_SCHEMA_VERSION,
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  runtimeMigrations,
  type OarRuntimeKind,
  type ResolvedExecutionSettings,
  type RuntimeAuthorizer,
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeModule,
  type RuntimeSecretReader
} from '../src/index.js';
import { manualCompactionForOar, permissionModesForOar } from '../src/installations.js';
import { resolvePermissionModeSessionConfig } from '../src/oar/session-service.js';
import { RuntimeStore } from '../src/store.js';
import {
  TURN_SNAPSHOT_MAX_FILES,
  TURN_SNAPSHOT_MAX_PATCH_BYTES,
  prepareTurnSnapshot
} from '../src/turn-snapshot-git.js';
import {
  SCOPE_ID,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const tempDirs: string[] = [];
const modulesToClose: RuntimeModule[] = [];
const dbsToClose: Database.Database[] = [];

function trackedDir(prefix = 'workbench-dsx1-rt-'): string {
  const dir = temporaryDirectory(prefix);
  tempDirs.push(dir);
  return dir;
}

function createRuntimeDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) {
      db.exec(statement);
    }
  }
  dbsToClose.push(db);
  return db;
}

function createEmptyDiscovery(
  candidates: readonly {
    readonly kind: string;
    readonly executablePath: string;
    readonly version?: string;
  }[] = []
): RuntimeDiscoveryService {
  return {
    async discover() {
      return {
        status: 'ok' as const,
        candidates: candidates.map((c) => ({
          kind: c.kind,
          executablePath: c.executablePath,
          ...(c.version === undefined ? {} : { version: c.version }),
          source: 'test' as const
        })),
        warnings: []
      };
    }
  };
}

const nullSecrets: RuntimeSecretReader = {
  async readWithVersion() {
    throw new Error('no secrets expected in native_current tests');
  }
};

function baseSettings(
  overrides: Partial<ResolvedExecutionSettings> = {}
): ResolvedExecutionSettings {
  return {
    roleRevision: 1,
    scopeId: SCOPE_ID,
    authSource: 'native_current',
    model: { providerId: 'openai', modelId: 'gpt-5.2' },
    instructions: [],
    skills: [],
    mcp: [],
    ...overrides
  };
}

function snapshotGitInternals(gitDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const walk = (dir: string, relBase: string) => {
    if (!existsSync(dir)) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
        map.set(rel, digest);
      }
    }
  };
  if (existsSync(path.join(gitDir, 'index'))) {
    map.set(
      'index',
      createHash('sha256').update(readFileSync(path.join(gitDir, 'index'))).digest('hex')
    );
  }
  walk(path.join(gitDir, 'objects'), 'objects');
  walk(path.join(gitDir, 'refs'), 'refs');
  return map;
}

afterEach(async () => {
  while (modulesToClose.length > 0) {
    await modulesToClose.pop()!.close().catch(() => undefined);
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('DSX-1 OAR ExecutionPermissionMode capabilities & mapping', () => {
  it('declares truthful permissionModes and manualCompaction capabilities across real OAR adapters', async () => {
    const adapter = createDefaultOarRuntimeAdapter();
    const root = trackedDir('workbench-dsx1-caps-');
    const db = createRuntimeDb();

    const kinds: ReadonlyArray<{ kind: OarRuntimeKind; version: string; expectedModes: readonly string[]; expectedCompaction: 'supported' | 'unsupported' }> = [
      {
        kind: 'codex',
        version: '0.170.0',
        expectedModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'claude',
        version: '2.1.322',
        expectedModes: ['full-access', 'auto', 'accept-edits', 'plan'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'opencode',
        version: '2.4.3',
        expectedModes: ['full-access', 'plan'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'antigravity',
        version: '1.6.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      },
      {
        kind: 'dsh',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'pi',
        version: '1.5.2',
        expectedModes: ['full-access', 'plan'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'kimi',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      },
      {
        kind: 'grok',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'qwen',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      },
      {
        kind: 'factory',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'qoder',
        version: '1.2.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'supported'
      },
      {
        kind: 'codebuddy',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      },
      {
        kind: 'devin',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      },
      {
        kind: 'bottega',
        version: '1.0.0',
        expectedModes: ['full-access'],
        expectedCompaction: 'unsupported'
      }
    ];

    for (const item of kinds) {
      const caps = await adapter.sessionCapabilities(item.kind, {
        kind: 'available',
        via: 'executable',
        command: `/tmp/fake-${item.kind}`,
        version: item.version
      });
      const permCap = permissionModesForOar(item.kind, caps);
      expect(permCap.status).toBe('supported');
      expect(permCap.constraints).toEqual({
        supportedModes: item.expectedModes,
        defaultMode: 'full-access'
      });
      const compactCap = manualCompactionForOar(caps);
      expect(caps.manualCompaction?.kind).toBe(item.expectedCompaction);
      expect(compactCap.status).toBe(item.expectedCompaction);
    }
    expect(
      manualCompactionForOar({
        mcpTransports: ['stdio'],
        manualCompaction: { kind: 'unsupported', reason: 'not supported' }
      })
    ).toMatchObject({ status: 'unsupported' });
    expect(manualCompactionForOar({ mcpTransports: ['stdio'] })).toEqual({
      status: 'unsupported',
      reasonCode: 'compaction_unsupported',
      constraints: {}
    });

    // Also verify registered RuntimeInstallation exposes capabilities via RuntimeModule
    const harness = createScriptedOarAdapter({
      sessionCapabilities: async (kind) => ({
        mcpTransports: ['stdio', 'http'],
        manualCompaction:
          kind === 'codex' || kind === 'claude'
            ? { kind: 'supported', activeTurn: 'reject' }
            : undefined
      })
    });
    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const reg = await mod.installations.register({ kind: 'codex', executablePath: codexBin });
    expect(reg.capabilities.permissionModes).toEqual({
      status: 'supported',
      reasonCode: 'oar-permission-modes',
      constraints: {
        supportedModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit'],
        defaultMode: 'full-access'
      }
    });
    expect(reg.capabilities.manualCompaction).toEqual({
      status: 'supported',
      reasonCode: 'oar-manual-compaction',
      constraints: { activeTurn: 'reject' }
    });
  });

  it('maps Codex & Claude permission modes accurately, re-prepares & resumes on mode switch, fails closed when unsupported, and iron-locks builder_readonly', async () => {
    const root = trackedDir('workbench-dsx1-modes-');
    const ws = workspace(root, 'ws');
    const db = createRuntimeDb();

    const harness = createScriptedOarAdapter({
      sessionCapabilities: async (kind) => ({
        mcpTransports: ['stdio', 'http'],
        refusedSessionOptions:
          kind === 'claude'
            ? { nativePermissions: 'not supported' }
            : {}
      })
    });
    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    const claudeBin = path.join(root, 'claude');
    const opencodeBin = path.join(root, 'opencode');
    const kimiBin = path.join(root, 'kimi');
    for (const p of [codexBin, claudeBin, opencodeBin, kimiBin]) {
      writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const codexInst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });
    const claudeInst = await mod.installations.register({ kind: 'claude', executablePath: claudeBin });
    const opencodeInst = await mod.installations.register({
      kind: 'opencode',
      executablePath: opencodeBin
    });
    const kimiInst = await mod.installations.register({
      kind: 'kimi',
      executablePath: kimiBin
    });

    // 1. Fail-closed on unsupported permissionMode before openSession (both prepare throw & start rejected receipt)
    await expect(
      mod.nativeSessions.prepare({
        runtimeId: kimiInst.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: baseSettings({ permissionMode: 'plan' })
      })
    ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'permission_mode_unsupported' });

    const rejectedOpencode = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: kimiInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({ permissionMode: 'plan' }),
      input: { kind: 'message', text: 'hello' }
    });
    expect(rejectedOpencode).toMatchObject({
      status: 'rejected',
      reasonCode: 'permission_mode_unsupported'
    });

    const rejectedClaude = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: claudeInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        permissionMode: 'inherit'
      }),
      input: { kind: 'message', text: 'hello' }
    });
    expect(rejectedClaude).toMatchObject({
      status: 'rejected',
      reasonCode: 'permission_mode_unsupported'
    });
    expect(harness.openedSessions).toHaveLength(0);

    // 2. Codex across all 5 modes + cross-turn session resume with preserved nativeSessionId
    const codexStart1 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({ permissionMode: 'auto' }),
      input: { kind: 'message', text: 'turn 1 auto' }
    });
    await waitFor(
      () => mod.executions.observe(codexStart1.executionId!),
      (s) => s.state === 'succeeded'
    );
    expect(harness.openedSessions[0]?.options.nativePermissions).toBe('inherit');
    expect(harness.openedSessions[0]?.options.launchArgs).toEqual([
      '-c',
      'sandbox_mode="workspace-write"',
      '-c',
      'approval_policy="on-request"',
      '-c',
      'approvals_reviewer="guardian_subagent"'
    ]);
    expect(harness.openedSessions[0]?.options.env?.OAR_CODEX_SANDBOX).toBe('workspace-write');

    // Switch Codex mode to 'plan' on next turn -> re-prepares & resumes nativeSessionId!
    const codexStart2 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: codexStart1.nativeSessionRef,
      settings: baseSettings({ permissionMode: 'plan' }),
      input: { kind: 'message', text: 'turn 2 plan' }
    });
    await waitFor(
      () => mod.executions.observe(codexStart2.executionId!),
      (s) => s.state === 'succeeded'
    );
    expect(harness.openedSessions).toHaveLength(2);
    expect(harness.openedSessions[1]?.options.resume).toBe(codexStart1.nativeSessionRef!.sessionId);
    expect(harness.openedSessions[1]?.options.env?.OAR_CODEX_SANDBOX).toBe('read-only');
    expect(harness.openedSessions[1]?.context?.codexSandboxMode).toBe('read-only');
    expect(harness.openedSessions[0]?.disposed).toBe(true);

    // Codex accept-edits & inherit & full-access
    const codexStart3 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: codexStart1.nativeSessionRef,
      settings: baseSettings({ permissionMode: 'accept-edits' }),
      input: { kind: 'message', text: 'turn 3 accept-edits' }
    });
    await waitFor(
      () => mod.executions.observe(codexStart3.executionId!),
      (s) => s.state === 'succeeded'
    );
    expect(harness.openedSessions[2]?.options.env?.OAR_CODEX_SANDBOX).toBe('workspace-write');
    expect(harness.openedSessions[2]?.context?.codexSandboxMode).toBe('workspace-write');

    const codexStart4 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: codexStart1.nativeSessionRef,
      settings: baseSettings({ permissionMode: 'inherit' }),
      input: { kind: 'message', text: 'turn 4 inherit' }
    });
    await waitFor(
      () => mod.executions.observe(codexStart4.executionId!),
      (s) => s.state === 'succeeded'
    );
    expect(harness.openedSessions[3]?.options.nativePermissions).toBe('inherit');
    expect(harness.openedSessions[3]?.options.launchArgs).toBeUndefined();

    // 3. Claude modes: auto -> dontAsk, accept-edits -> acceptEdits, plan -> plan + disallowedTools
    for (const [mode, expectedFlag] of [
      ['auto', 'dontAsk'],
      ['accept-edits', 'acceptEdits'],
      ['plan', 'plan']
    ] as const) {
      const res = await mod.executions.start({
        operationId: randomUUID(),
        runtimeId: claudeInst.runtimeId,
        workspaceDirectory: ws,
        settings: baseSettings({
          model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
          permissionMode: mode
        }),
        input: { kind: 'message', text: `claude ${mode}` }
      });
      await waitFor(
        () => mod.executions.observe(res.executionId!),
        (s) => s.state === 'succeeded'
      );
      const lastOpen = harness.openedSessions[harness.openedSessions.length - 1]!;
      expect(lastOpen.options.launchArgs).toEqual(['--permission-mode', expectedFlag]);
      if (mode === 'plan') {
        expect(lastOpen.options.disallowedTools?.length).toBeGreaterThan(0);
      } else {
        expect(lastOpen.options.disallowedTools).toBeUndefined();
      }
    }

    // 4. Iron lock: permissionProfile === 'builder_readonly' ignores permissionMode: 'full-access' & 'inherit'
    const builderCodex = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({
        permissionProfile: 'builder_readonly',
        permissionMode: 'full-access'
      }),
      input: { kind: 'message', text: 'builder codex' }
    });
    await waitFor(
      () => mod.executions.observe(builderCodex.executionId!),
      (s) => s.state === 'succeeded'
    );
    const codexBuilderOpen = harness.openedSessions[harness.openedSessions.length - 1]!;
    expect(codexBuilderOpen.context?.builderReadOnly).toBe(true);
    expect(codexBuilderOpen.options.nativePermissions).toBeUndefined();

    const builderClaude = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: claudeInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        permissionProfile: 'builder_readonly',
        permissionMode: 'full-access'
      }),
      input: { kind: 'message', text: 'builder claude' }
    });
    await waitFor(
      () => mod.executions.observe(builderClaude.executionId!),
      (s) => s.state === 'succeeded'
    );
    const claudeBuilderOpen = harness.openedSessions[harness.openedSessions.length - 1]!;
    expect(claudeBuilderOpen.context?.builderReadOnly).toBe(true);
    expect(claudeBuilderOpen.options.userConfiguration).toEqual({
    exclude: ['instructions', 'mcp']
  });
    expect(claudeBuilderOpen.options.launchArgs).toEqual(['--permission-mode', 'plan']);
    expect(claudeBuilderOpen.options.disallowedTools?.length).toBeGreaterThan(0);
  });

  it('brackets process.env.OAR_CODEX_SANDBOX synchronously on real DefaultOarRuntimeAdapter.openSession', async () => {
    const adapter = new DefaultOarRuntimeAdapter();
    const hadBefore = Object.prototype.hasOwnProperty.call(process.env, 'OAR_CODEX_SANDBOX');
    const prevValue = process.env.OAR_CODEX_SANDBOX;
    const fakeShimDir = trackedDir('workbench-dsx1-adapter-');
    const ws = workspace(fakeShimDir, 'ws');
    const codexHome = path.join(fakeShimDir, 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const logPath = path.join(fakeShimDir, 'invocations.jsonl');

    // Fake codex app-server shim that logs CLI argv (OAR passes -c sandbox_mode="...")
    const shimPath = path.join(fakeShimDir, 'codex');
    writeFileSync(
      shimPath,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), envSandbox: process.env.OAR_CODEX_SANDBOX }) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'codex', version: '0.174.0' } } }) + '\\n');
  } else if (msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thread-ws-write-1', model: 'gpt-6.2-sol', modelProvider: 'openai' } } }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );

    const session = await adapter.openSession(
      'codex',
      { via: 'executable', command: shimPath, version: '0.174.0' },
      { cwd: ws, model: 'gpt-6.2-sol', env: { CODEX_HOME: codexHome } },
      { codexSandboxMode: 'workspace-write' }
    );
    try {
      expect(session.id).toBe('thread-ws-write-1');
    } finally {
      await session.dispose();
    }

    // Host process.env.OAR_CODEX_SANDBOX must remain untouched right after openSession
    if (!hadBefore) {
      expect(process.env.OAR_CODEX_SANDBOX).toBeUndefined();
    } else {
      expect(process.env.OAR_CODEX_SANDBOX).toBe(prevValue);
    }

    const recorded = JSON.parse(readFileSync(logPath, 'utf8').trim()) as {
      argv: string[];
      envSandbox?: string;
    };
    expect(recorded.argv).toContain('sandbox_mode="workspace-write"');
  });
});

describe('DSX-1 zero-pollution Git snapshots, fallback, contextUsage, and compactSession', () => {
  it('captures added/modified/renamed/deleted/truncated diffs in real Git repo with ZERO mutation to .git and zero temp residue', async () => {
    expect(RUNTIME_SCHEMA_VERSION).toBe(16);
    const root = trackedDir('workbench-dsx1-git-');
    const repo = workspace(root, 'repo');

    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test Author',
          GIT_AUTHOR_EMAIL: 'author@example.com',
          GIT_COMMITTER_NAME: 'Test Author',
          GIT_COMMITTER_EMAIL: 'author@example.com'
        },
        encoding: 'utf8'
      });

    git(['init', '-b', 'main']);
    writeFileSync(path.join(repo, 'README.md'), 'line1\nline2\n');
    writeFileSync(path.join(repo, 'old-name.ts'), 'export const keep = 1;\n');
    writeFileSync(path.join(repo, 'to-delete.txt'), 'delete me\n');
    git(['add', '.']);
    git(['commit', '-m', 'initial']);

    // Pre-existing dirty uncommitted change BEFORE turn starts (must NOT appear in turn snapshot!)
    writeFileSync(path.join(repo, 'dirty-preexisting.txt'), 'already dirty before turn\n');

    const beforeGitHashes = snapshotGitInternals(path.join(repo, '.git'));
    const tmpBefore = new Set(
      readdirSync(os.tmpdir()).filter((name) => name.startsWith('wb-turn-snap-'))
    );

    const db = createRuntimeDb();
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        // Perform actual filesystem edits during the turn:
        writeFileSync(path.join(repo, 'added.txt'), 'brand new file\n');
        writeFileSync(path.join(repo, 'README.md'), 'line1\nline2 modified\n');
        unlinkSync(path.join(repo, 'to-delete.txt'));
        unlinkSync(path.join(repo, 'old-name.ts'));
        writeFileSync(path.join(repo, 'new-name.ts'), 'export const keep = 1;\n');
        // > 16 KiB single-file diff to trigger patch truncation
        const bigPayload = Array.from({ length: 600 }, (_, i) => `const line_${i} = "${'x'.repeat(30)}";`).join('\n');
        writeFileSync(path.join(repo, 'large-file.ts'), `${bigPayload}\n`);
        turn.say('all file edits completed');
      }
    });

    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const inst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });

    const start = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: inst.runtimeId,
      workspaceDirectory: repo,
      settings: baseSettings(),
      input: { kind: 'message', text: 'make edits' }
    });

    const terminalSnap = await waitFor(
      () => mod.executions.observe(start.executionId!),
      (snap) => snap.state === 'succeeded'
    );
    expect(terminalSnap.state).toBe('succeeded');

    // 1. Verify ZERO bytes modified in user .git/index, .git/objects, .git/refs!
    const afterGitHashes = snapshotGitInternals(path.join(repo, '.git'));
    expect(afterGitHashes).toEqual(beforeGitHashes);

    // 2. Verify ZERO leftover wb-turn-snap-* temp dirs!
    const tmpAfter = readdirSync(os.tmpdir()).filter((name) => name.startsWith('wb-turn-snap-'));
    const leaked = tmpAfter.filter((name) => !tmpBefore.has(name));
    expect(leaked).toEqual([]);

    // 3. Verify executionTurnSnapshot persisted accuracy
    const turnSnap = await mod.executions.executionTurnSnapshot!(start.executionId!);
    expect(turnSnap.status).toBe('ready');
    if (turnSnap.status !== 'ready') throw new Error('expected ready');
    expect(turnSnap.truncated).toBe(true);
    expect(turnSnap.more).toBe(false);

    const fileMap = new Map(turnSnap.files.map((f) => [f.file, f]));
    expect(fileMap.has('dirty-preexisting.txt')).toBe(false);
    expect(fileMap.get('added.txt')).toMatchObject({
      file: 'added.txt',
      status: 'added',
      additions: 1,
      deletions: 0,
      patchStatus: 'available'
    });
    expect(fileMap.get('README.md')).toMatchObject({
      file: 'README.md',
      status: 'modified',
      additions: 1,
      deletions: 1,
      patchStatus: 'available'
    });
    expect(fileMap.get('to-delete.txt')).toMatchObject({
      file: 'to-delete.txt',
      status: 'deleted',
      additions: 0,
      deletions: 1,
      patchStatus: 'available'
    });
    const renamed = fileMap.get('new-name.ts');
    expect(renamed).toBeDefined();
    expect(renamed?.status).toBe('modified');
    expect(renamed?.patchStatus).toBe('available');
    expect(renamed?.patch).toContain('rename from old-name.ts');
    expect(renamed?.patch).toContain('rename to new-name.ts');

    const bigFile = fileMap.get('large-file.ts');
    expect(bigFile).toBeDefined();
    expect(bigFile?.patchStatus).toBe('truncated');
    expect(Buffer.byteLength(bigFile!.patch!, 'utf8')).toBeLessThanOrEqual(
      TURN_SNAPSHOT_MAX_PATCH_BYTES
    );

    // 4. Verify terminal event data carries exact matching turnChangesSummary
    const eventsPage = await mod.executions.events(start.executionId!, 0, 50);
    const terminalEvent = eventsPage.events.find((e) => e.kind === 'terminal');
    expect(terminalEvent).toBeDefined();
    const summary = terminalEvent!.data.turnChangesSummary as {
      fileCount: number;
      additions: number;
      deletions: number;
      more: boolean;
      truncated: boolean;
      files: Array<{ file: string; status: string }>;
    };
    expect(summary).toBeDefined();
    expect(summary.fileCount).toBe(turnSnap.files.length);
    expect(summary.truncated).toBe(true);
    expect(summary.more).toBe(false);
    expect(summary.files.map((f) => f.file)).toEqual(turnSnap.files.map((f) => f.file));
  });

  it('caps > 100 changed files with more: true and cleans up on non-Git fallback', async () => {
    const root = trackedDir('workbench-dsx1-cap-');
    const repo = workspace(root, 'repo-many');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
      { cwd: repo }
    );

    const tmpBefore = new Set(
      readdirSync(os.tmpdir()).filter((name) => name.startsWith('wb-turn-snap-'))
    );
    const snapSession = await prepareTurnSnapshot({ workspaceDirectory: repo });
    expect(snapSession.isGit).toBe(true);
    try {
      for (let i = 0; i < 105; i += 1) {
        writeFileSync(path.join(repo, `file-${String(i).padStart(3, '0')}.txt`), `val-${i}\n`);
      }
      const captured = await snapSession.finalize([]);
      expect(captured.status).toBe('ready');
      expect(captured.files).toHaveLength(TURN_SNAPSHOT_MAX_FILES);
      expect(captured.more).toBe(true);
      expect(captured.summary?.fileCount).toBe(TURN_SNAPSHOT_MAX_FILES);
      expect(captured.summary?.more).toBe(true);
    } finally {
      snapSession.cleanup();
    }
    const leaked = readdirSync(os.tmpdir()).filter(
      (name) => name.startsWith('wb-turn-snap-') && !tmpBefore.has(name)
    );
    expect(leaked).toEqual([]);

    // Non-Git fallback from OAR tool_call_ended fileChanges (excluding outside-workspace escapes)
    const nonGitWs = workspace(root, 'plain-dir');
    const db = createRuntimeDb();
    const outsidePath = path.join(root, 'secret-outside.txt');
    writeFileSync(outsidePath, 'outside\n');
    writeFileSync(path.join(nonGitWs, 'inside.txt'), 'edited\n');

    const listeners = new Set<(event: Event) => void>();
    const harness = createScriptedOarAdapter({
      wrapSession: (session) => ({
        ...session,
        events(listener, cursor) {
          listeners.add(listener);
          const unsub = session.events(listener, cursor);
          return () => {
            listeners.delete(listener);
            unsub();
          };
        },
        async prompt(input, opts) {
          for (const listener of listeners) {
            listener({
              kind: 'tool_call_ended',
              seq: 900,
              sessionId: session.id,
              agentPath: [],
              callId: 'call-edit-1',
              result: 'ok',
              fileChanges: [
                { path: 'inside.txt', kind: 'modified' },
                { path: '../secret-outside.txt', kind: 'modified' },
                { path: outsidePath, kind: 'added' }
              ]
            } as unknown as Event);
          }
          return session.prompt(input, opts);
        }
      })
    });

    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const inst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });

    const start = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: inst.runtimeId,
      workspaceDirectory: nonGitWs,
      settings: baseSettings(),
      input: { kind: 'message', text: 'edit plain dir' }
    });
    await waitFor(
      () => mod.executions.observe(start.executionId!),
      (snap) => snap.state === 'succeeded'
    );
    const nonGitSnap = await mod.executions.executionTurnSnapshot!(start.executionId!);
    expect(nonGitSnap.status).toBe('ready');
    if (nonGitSnap.status !== 'ready') throw new Error('expected ready');
    expect(nonGitSnap.files).toEqual([
      {
        file: 'inside.txt',
        status: 'modified',
        additions: 0,
        deletions: 0,
        patchStatus: 'omitted',
        more: false
      }
    ]);
  });

  it('projects contextUsage onto usage events and supports compactSession (live, resumed, unsupported, and busy)', async () => {
    const root = trackedDir('workbench-dsx1-compact-');
    const ws = workspace(root, 'ws');
    const db = createRuntimeDb();

    let compactCalls = 0;
    let currentTokens = 42_000;
    let currentWindow = 200_000;
    let releaseSlowTurn: (() => void) | undefined;
    let notifyTurnEntered: (() => void) | undefined;
    let holdNextTurn = false;

    const harness = createScriptedOarAdapter({
      sessionCapabilities: async (kind) => ({
        mcpTransports: ['stdio', 'http'],
        manualCompaction:
          kind === 'opencode'
            ? undefined
            : { kind: 'supported', activeTurn: 'reject' }
      }),
      turn: async (turn) => {
        if (holdNextTurn) {
          await new Promise<void>((resolve) => {
            releaseSlowTurn = resolve;
            notifyTurnEntered?.();
          });
        }
        turn.say('ok');
      },
      wrapSession: (session) =>
        ({
          ...session,
          contextUsage: () => ({
            seq: 1,
            value: { tokens: currentTokens, contextWindow: currentWindow, percent: 21 }
          }),
          compact: async () => {
            compactCalls += 1;
            currentTokens = 8_500;
            return {
              kind: 'completed',
              request: { kind: 'request', seq: 1 },
              frame: { kind: 'frame', seq: 2 }
            } as unknown as Awaited<ReturnType<NonNullable<Session['compact']>>>;
          }
        }) as Session
    });

    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    const opencodeBin = path.join(root, 'opencode');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(opencodeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const codexInst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });
    const opencodeInst = await mod.installations.register({
      kind: 'opencode',
      executablePath: opencodeBin
    });

    const start1 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'turn for context usage' }
    });
    await waitFor(
      () => mod.executions.observe(start1.executionId!),
      (snap) => snap.state === 'succeeded'
    );
    const events1 = await mod.executions.events(start1.executionId!, 0, 50);
    const usageEvents = events1.events.filter((e) => e.kind === 'usage');
    expect(usageEvents.length).toBeGreaterThanOrEqual(1);
    const lastUsage = usageEvents[usageEvents.length - 1]!;
    expect(lastUsage.data.contextTokens).toBe(42_000);
    expect(lastUsage.data.contextWindow).toBe(200_000);

    // 1. Live in-memory compactSession
    const compactLive = await mod.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: start1.nativeSessionRef!,
      settings: baseSettings(),
      operationId: randomUUID()
    });
    expect(compactLive).toMatchObject({
      status: 'completed',
      nativeSessionRef: start1.nativeSessionRef!,
      contextUsage: { contextTokens: 8_500, contextWindow: 200_000 }
    });
    expect(compactCalls).toBe(1);

    // 2. Reject compaction during an active turn with session_busy
    holdNextTurn = true;
    releaseSlowTurn = undefined;
    const turnEntered = new Promise<void>((resolve) => {
      notifyTurnEntered = resolve;
    });
    const busyRun = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: start1.nativeSessionRef!,
      settings: baseSettings(),
      input: { kind: 'message', text: 'slow turn' }
    });
    await turnEntered;
    await expect(
      mod.executions.compactSession!({
        runtimeId: codexInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: start1.nativeSessionRef!,
        settings: baseSettings(),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'session_busy' });
    holdNextTurn = false;
    releaseSlowTurn!();
    await waitFor(
      () => mod.executions.observe(busyRun.executionId!),
      (snap) => snap.state === 'succeeded'
    );

    // 3. Unsupported runtime fails closed with compaction_unsupported on an owned session
    const opencodeStart = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: opencodeInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'seed opencode session' }
    });
    await waitFor(
      () => mod.executions.observe(opencodeStart.executionId!),
      (snap) => snap.state === 'succeeded'
    );
    await expect(
      mod.executions.compactSession!({
        runtimeId: opencodeInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: opencodeStart.nativeSessionRef!,
        settings: baseSettings(),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'compaction_unsupported' });

    // 4. Cold-open resume path on RuntimeExecutionService.compactSession after disposing live handle
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const liveRow = store.getSession(start1.nativeSessionRef!.sessionId);
    expect(liveRow).toBeDefined();
    // Dispose current live session so compactSession must resume nativeSessionId
    await harness.activeSessions.get(start1.nativeSessionRef!.sessionId)?.dispose();
    // Open via switched permissionMode ('plan') to trigger prepare + resume
    const compactCold = await mod.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: start1.nativeSessionRef!,
      settings: baseSettings({ permissionMode: 'plan' }),
      operationId: randomUUID()
    });
    expect(compactCold.status).toBe('completed');
    expect(compactCalls).toBe(2);
    expect(harness.openedSessions[harness.openedSessions.length - 1]?.options.resume).toBe(
      start1.nativeSessionRef!.sessionId
    );
  });

  it('DSX1-R1-01 & DSX1-R1-06: safely downgrades dangerous repo git configs / old git / strips inherited GIT_*, and preserves tracked .gitignore files and C-quoted diff paths', async () => {
    const root = trackedDir('workbench-dsx1-git-r2-');

    // 1. Dangerous .git/config keys (`core.fsmonitor` & `filter.*.clean`) must NEVER run; fall back cleanly to OAR fileChanges
    const dangerRepo = path.join(root, 'danger-repo');
    mkdirSync(dangerRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: dangerRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dangerRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dangerRepo });
    writeFileSync(path.join(dangerRepo, 'app.ts'), 'export const a = 1;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: dangerRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dangerRepo });

    const markerFsmon = path.join(root, 'fsmonitor-executed');
    const markerFilter = path.join(root, 'filter-executed');
    execFileSync('git', ['config', 'core.fsmonitor', `touch ${JSON.stringify(markerFsmon)}`], { cwd: dangerRepo });
    execFileSync('git', ['config', 'filter.evil.clean', `touch ${JSON.stringify(markerFilter)}`], { cwd: dangerRepo });
    writeFileSync(path.join(dangerRepo, '.gitattributes'), '*.ts filter=evil\n');

    const dangerSnap = await prepareTurnSnapshot({ workspaceDirectory: dangerRepo });
    expect(dangerSnap.isGit).toBe(false);
    expect(existsSync(markerFsmon)).toBe(false);
    expect(existsSync(markerFilter)).toBe(false);
    const dangerFinal = await dangerSnap.finalize([{ path: 'app.ts', kind: 'modified' }]);
    expect(dangerFinal.files[0]).toMatchObject({ file: 'app.ts', patchStatus: 'omitted' });

    // 2. Git < 2.38 on PATH safely downgrades to fallback without executing snapshot git commands
    const oldGitBin = path.join(root, 'old-git-bin');
    mkdirSync(oldGitBin, { recursive: true });
    writeFileSync(
      path.join(oldGitBin, 'git'),
      '#!/bin/sh\nif [ "$1" = "--version" ] || [ "$*" != "${*#--version}" ]; then echo "git version 2.37.9"; exit 0; fi\nexit 99\n',
      { mode: 0o755 }
    );
    const oldPath = process.env.PATH;
    process.env.PATH = `${oldGitBin}:${oldPath ?? ''}`;
    try {
      const oldRepo = path.join(root, 'old-git-repo');
      mkdirSync(oldRepo, { recursive: true });
      const oldSnap = await prepareTurnSnapshot({ workspaceDirectory: oldRepo });
      expect(oldSnap.isGit).toBe(false);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }

    // 3. Tracked file matching `.gitignore`, C-quoted paths (quotes / spaces / non-ASCII), and polluted inherited `GIT_*` env
    const realRepo = path.join(root, 'clean-repo');
    mkdirSync(path.join(realRepo, 'docs'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo });
    writeFileSync(path.join(realRepo, '.gitignore'), '*.ignored\n');
    writeFileSync(path.join(realRepo, 'secret.ignored'), 'v1\n');
    const quotedRel = 'docs/你好 "world".txt';
    writeFileSync(path.join(realRepo, quotedRel), 'line 1\n');
    execFileSync('git', ['add', '-f', '.gitignore', 'secret.ignored', quotedRel], { cwd: realRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo });

    const prevGitIndex = process.env.GIT_INDEX_FILE;
    const prevGitConfigParams = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_INDEX_FILE = path.join(root, 'poisoned-index');
    process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=/bin/false'";
    try {
      const snap = await prepareTurnSnapshot({ workspaceDirectory: realRepo });
      expect(snap.isGit).toBe(true);
      writeFileSync(path.join(realRepo, 'secret.ignored'), 'v1\nv2\n');
      writeFileSync(path.join(realRepo, quotedRel), 'line 1\nline 2\n');
      const result = await snap.finalize([]);
      expect(existsSync(path.join(root, 'poisoned-index'))).toBe(false);
      expect(result.status).toBe('ready');
      const ignoredFile = result.files.find((f) => f.file === 'secret.ignored');
      const quotedFile = result.files.find((f) => f.file === quotedRel);
      expect(ignoredFile).toMatchObject({ status: 'modified', additions: 1, deletions: 0, patchStatus: 'available' });
      expect(ignoredFile?.patch).toContain('+v2');
      expect(quotedFile).toMatchObject({ status: 'modified', additions: 1, deletions: 0, patchStatus: 'available' });
      expect(quotedFile?.patch).toContain('+line 2');
    } finally {
      if (prevGitIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = prevGitIndex;
      if (prevGitConfigParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevGitConfigParams;
    }
  });

  it('DSX1-R1-02 & DSX1-R1-03: enforces single persisted ownership auth, refuses builder_readonly compaction, replays opId, holds claim on live unconfirmed, and recovers on startup', async () => {
    const root = trackedDir('workbench-dsx1-comp-r2-');
    const ws = workspace(root, 'ws');
    const wsOther = workspace(root, 'ws-other');
    const dbPath = path.join(root, 'runtime-r2.sqlite3');
    const db = new Database(dbPath);
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    dbsToClose.push(db);

    const authCalls: Array<{ action: string; scopeId?: string; workspaceDirectory?: string }> = [];
    const spyingAuthorizer: RuntimeAuthorizer = {
      authorize(action, context) {
        authCalls.push({
          action,
          ...(context.scopeId === undefined ? {} : { scopeId: context.scopeId }),
          ...(context.workspaceDirectory === undefined
            ? {}
            : { workspaceDirectory: context.workspaceDirectory })
        });
      }
    };

    let compactInvocations = 0;
    let nextCompactOutcome: 'completed' | 'unconfirmed' = 'completed';

    const harness = createScriptedOarAdapter({
      sessionCapabilities: async () => ({
        mcpTransports: ['stdio', 'http'],
        manualCompaction: { kind: 'supported', activeTurn: 'reject' }
      }),
      wrapSession: (session) =>
        ({
          ...session,
          compact: async () => {
            compactInvocations += 1;
            if (nextCompactOutcome === 'unconfirmed') {
              return {
                kind: 'unconfirmed',
                code: 'timeout',
                reason: 'Native compact frame timed out'
              } as unknown as Awaited<ReturnType<NonNullable<Session['compact']>>>;
            }
            return {
              kind: 'completed',
              request: { kind: 'request', seq: 1 },
              frame: { kind: 'frame', seq: 2 }
            } as unknown as Awaited<ReturnType<NonNullable<Session['compact']>>>;
          }
        }) as Session
    });

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const mod1 = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: spyingAuthorizer,
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod1);

    const codexInst = await mod1.installations.register({ kind: 'codex', executablePath: codexBin });
    const startStd = await mod1.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'seed std session' }
    });
    await waitFor(() => mod1.executions.observe(startStd.executionId!), (s) => s.state === 'succeeded');

    const startBuilder = await mod1.executions.start({
      operationId: randomUUID(),
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings({ permissionProfile: 'builder_readonly', permissionMode: 'full-access' }),
      input: { kind: 'message', text: 'seed readonly session' }
    });
    await waitFor(() => mod1.executions.observe(startBuilder.executionId!), (s) => s.state === 'succeeded');

    // Cross-scope & cross-directory compact requests rejected before session.compact()
    await expect(
      mod1.executions.compactSession!({
        runtimeId: codexInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: startStd.nativeSessionRef!,
        settings: baseSettings({ scopeId: randomUUID() }),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'session_scope_mismatch' });

    await expect(
      mod1.executions.compactSession!({
        runtimeId: codexInst.runtimeId,
        workspaceDirectory: wsOther,
        nativeSessionRef: startStd.nativeSessionRef!,
        settings: baseSettings(),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'session_directory_mismatch' });

    // Refuses builder_readonly session compaction (both via settings and persisted handle/prep)
    await expect(
      mod1.executions.compactSession!({
        runtimeId: codexInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: startBuilder.nativeSessionRef!,
        settings: baseSettings({ permissionProfile: 'standard' }),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'builder_readonly_compaction_disallowed' });
    expect(compactInvocations).toBe(0);

    // Single authorizer check on successful compaction & idempotent replay without second session.compact()
    authCalls.length = 0;
    const completedOpId = randomUUID();
    const firstCompact = await mod1.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: startStd.nativeSessionRef!,
      settings: baseSettings(),
      operationId: completedOpId
    });
    expect(firstCompact.status).toBe('completed');
    expect(compactInvocations).toBe(1);
    expect(authCalls.filter((c) => c.action === 'execution.compact')).toHaveLength(1);

    const replayCompact = await mod1.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: startStd.nativeSessionRef!,
      settings: baseSettings(),
      operationId: completedOpId
    });
    expect(replayCompact).toEqual(firstCompact);
    expect(compactInvocations).toBe(1);

    // Live unconfirmed retains operation record AND claim (blocks new turn/compaction until restart recovery)
    nextCompactOutcome = 'unconfirmed';
    const unconfirmedOpId = randomUUID();
    const unconfirmedReceipt = await mod1.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: startStd.nativeSessionRef!,
      settings: baseSettings(),
      operationId: unconfirmedOpId
    });
    expect(unconfirmedReceipt).toMatchObject({
      operationId: unconfirmedOpId,
      status: 'unconfirmed',
      reasonCode: 'compaction_timeout'
    });
    expect(compactInvocations).toBe(2);

    // Claim kept alive while unconfirmed in same process -> new opId compactSession gets session_busy
    await expect(
      mod1.executions.compactSession!({
        runtimeId: codexInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: startStd.nativeSessionRef!,
        settings: baseSettings(),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'session_busy' });

    // Same operationId replays stored unconfirmed receipt WITHOUT calling session.compact() again
    const replayUnconfirmed = await mod1.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: startStd.nativeSessionRef!,
      settings: baseSettings(),
      operationId: unconfirmedOpId
    });
    expect(replayUnconfirmed).toEqual(unconfirmedReceipt);
    expect(compactInvocations).toBe(2);

    // Simulate abrupt mid-flight crash: insert orphan 'preparing' op + reclaim row directly before restarting RuntimeModule
    const crashedOpId = randomUUID();
    db.prepare(
      `INSERT INTO runtime_compaction_operations
       (operation_id, runtime_id, native_session_id, request_hash, status, reason_code, receipt_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'preparing', NULL, NULL, '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`
    ).run(crashedOpId, codexInst.runtimeId, startStd.nativeSessionRef!.sessionId, 'hash-placeholder');

    await mod1.close();
    nextCompactOutcome = 'completed';

    const mod2 = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: spyingAuthorizer,
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod2);

    // After restart recovery: stale claim released so new compaction runs cleanly!
    const afterRestart = await mod2.executions.compactSession!({
      runtimeId: codexInst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: startStd.nativeSessionRef!,
      settings: baseSettings(),
      operationId: randomUUID()
    });
    expect(afterRestart.status).toBe('completed');
    expect(compactInvocations).toBe(3);

    // Crashed operation row was settled to 'unconfirmed' and never deleted
    const crashedRow = db
      .prepare('SELECT status, reason_code FROM runtime_compaction_operations WHERE operation_id = ?')
      .get(crashedOpId) as { status: string; reason_code: string };
    expect(crashedRow).toEqual({ status: 'unconfirmed', reason_code: 'compaction_unconfirmed' });
  });

  it('DSX1-R1-07 & DSX1-R1-08: reports waiting state as pending in executionTurnSnapshot and projects contextUsage independently of token deltas', async () => {
    const root = trackedDir('workbench-dsx1-wait-usage-');
    const ws = workspace(root, 'ws');
    const db = createRuntimeDb();

    let ctxTokens = 1_200;
    const ctxWindow = 200_000;
    let currentTotals = {
      input: 100,
      output: 20,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 120
    };
    let finishTurn: (() => void) | undefined;
    let turnStartedResolve: (() => void) | undefined;
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve;
    });
    let capturedObserver: ((event: Event) => void) | undefined;

    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turnStartedResolve?.();
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        ctxTokens = 18_900;
        turn.say('done');
      },
      wrapSession: (session) =>
        ({
          ...session,
          events(observer, eventOpts) {
            capturedObserver = observer;
            return session.events(observer, eventOpts);
          },
          usage: () => ({
            seq: 1,
            value: { total: currentTotals }
          }),
          contextUsage: () => ({
            seq: 1,
            value: { tokens: ctxTokens, contextWindow: ctxWindow, percent: 1 }
          })
        }) as Session
    });

    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const inst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });

    const start = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: inst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'check usage + waiting' }
    });
    await turnStarted;
    await waitFor(
      () => mod.executions.observe(start.executionId!),
      (s) => s.state === 'running'
    );
    await waitFor(
      () => capturedObserver,
      (obs): obs is (event: Event) => void => typeof obs === 'function'
    );

    // Emit initial usage WITH token delta
    capturedObserver!({
      kind: 'usage',
      seq: 100,
      sessionId: start.nativeSessionRef!.sessionId,
      agentPath: [],
      usage: { tokens: currentTotals, total: currentTotals }
    } as unknown as Event);

    await waitFor(
      () => mod.executions.events(start.executionId!, 0, 50),
      (page) => page.events.some((e) => e.kind === 'usage' && e.data.contextTokens === 1_200)
    );
    db.prepare(`UPDATE runtime_executions SET state = 'waiting' WHERE execution_id = ?`).run(
      start.executionId!
    );
    const waitingSnap = await mod.executions.executionTurnSnapshot!(start.executionId!);
    expect(waitingSnap).toEqual({
      executionId: start.executionId!,
      source: 'native-turn-snapshot',
      status: 'pending',
      reasonCode: 'turn_in_progress'
    });

    // Zero-delta usage event (totals unchanged) moving A (1_200) -> B (15_400) -> A (1_200),
    // plus an unchanged duplicate frame in between and non-zero delta return.
    ctxTokens = 15_400;
    capturedObserver!({
      kind: 'usage',
      seq: 101,
      sessionId: start.nativeSessionRef!.sessionId,
      agentPath: [],
      usage: {
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        total: currentTotals
      }
    } as unknown as Event);

    await waitFor(
      () => mod.executions.events(start.executionId!, 0, 50),
      (page) => page.events.some((e) => e.kind === 'usage' && e.data.contextTokens === 15_400)
    );

    // Identical repeated usage update (both totals and contextTokens unchanged) is skipped
    capturedObserver!({
      kind: 'usage',
      seq: 102,
      sessionId: start.nativeSessionRef!.sessionId,
      agentPath: [],
      usage: { tokens: currentTotals, total: currentTotals }
    } as unknown as Event);

    // Return contextTokens back to A (1_200) WITH non-zero delta AND verify it is NOT swallowed by UNIQUE(native_event_id)!
    ctxTokens = 1_200;
    currentTotals = {
      ...currentTotals,
      output: 35,
      total: 135
    };
    capturedObserver!({
      kind: 'usage',
      seq: 103,
      sessionId: start.nativeSessionRef!.sessionId,
      agentPath: [],
      usage: { tokens: currentTotals, total: currentTotals }
    } as unknown as Event);

    await waitFor(
      () => mod.executions.events(start.executionId!, 0, 50),
      (page) =>
        page.events.filter((e) => e.kind === 'usage' && e.data.contextTokens === 1_200).length === 2
    );

    // Restore running before turn completes and let turn_ended sample final ctxTokens = 18_900
    db.prepare(`UPDATE runtime_executions SET state = 'running' WHERE execution_id = ?`).run(
      start.executionId!
    );
    await waitFor(
      () => finishTurn,
      (fn): fn is () => void => typeof fn === 'function'
    );
    finishTurn!();
    await waitFor(
      () => mod.executions.observe(start.executionId!),
      (s) => s.state === 'succeeded'
    );
    const allEvents = await mod.executions.events(start.executionId!, 0, 50);
    const contextTokenSeries = allEvents.events
      .filter((e) => e.kind === 'usage')
      .map((e) => e.data.contextTokens);
    expect(contextTokenSeries).toEqual([1_200, 15_400, 1_200, 18_900]);
  });

  it('DSX1-R1-01 (R3): synthetic GIT_DIR ignores malicious .git/config edits written mid-turn and falls back on objectFormat=sha256 without running repo hooks', async () => {
    const root = trackedDir('workbench-dsx1-r3-git-');
    const repo = path.join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: repo, stdio: 'pipe' });
    writeFileSync(path.join(repo, 'app.txt'), 'line 1\n');
    execFileSync('git', ['add', 'app.txt'], { cwd: repo, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });

    const marker1 = path.join(root, 'midturn-fsmonitor.txt');
    const marker2 = path.join(root, 'midturn-diff.txt');
    const snap = await prepareTurnSnapshot({ workspaceDirectory: repo });
    expect(snap.isGit).toBe(true);

    try {
      // Simulate malicious or agent writes to real .git/config DURING the turn
      writeFileSync(
        path.join(repo, '.git', 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = !touch ${marker1}\n[diff]\n\texternal = !touch ${marker2}\n`,
        'utf8'
      );
      writeFileSync(path.join(repo, 'app.txt'), 'line 1\nline 2\n');

      const result = await snap.finalize([]);
      expect(result.status).toBe('ready');
      expect(existsSync(marker1)).toBe(false);
      expect(existsSync(marker2)).toBe(false);
      expect(result.files.map((f) => f.file)).toEqual(['app.txt']);
      expect(result.files[0]).toMatchObject({ status: 'modified', additions: 1, deletions: 0 });
    } finally {
      snap.cleanup();
    }

    // Unsupported objectFormat=sha256 in real .git/config degrades cleanly without running hooks
    const sha256Repo = path.join(root, 'sha256-repo');
    mkdirSync(path.join(sha256Repo, '.git', 'objects'), { recursive: true });
    mkdirSync(path.join(sha256Repo, '.git', 'refs'), { recursive: true });
    writeFileSync(path.join(sha256Repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const preMarker = path.join(root, 'sha256-hook-marker.txt');
    writeFileSync(
      path.join(sha256Repo, '.git', 'config'),
      `[core]\n\trepositoryformatversion = 1\n\tfsmonitor = !touch ${preMarker}\n[extensions]\n\tobjectFormat = sha256\n`
    );
    const sha256Snap = await prepareTurnSnapshot({ workspaceDirectory: sha256Repo });
    expect(sha256Snap.isGit).toBe(false);
    expect(existsSync(preMarker)).toBe(false);
    const sha256Fallback = await sha256Snap.finalize([{ path: 'notes.md', kind: 'added' }]);
    expect(sha256Fallback.files.map((f) => f.file)).toEqual(['notes.md']);
  });

  it('DSX1-R1-03 (R3): removes public NativeSessionService.compactSession, drains/settles timed-out compactions on dispose(), and forbids late DB writes', async () => {
    const root = trackedDir('workbench-dsx1-r3-dispose-');
    const ws = workspace(root, 'ws');
    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const createLocalDb = () => {
      const db = new Database(':memory:');
      for (const migration of runtimeMigrations) {
        for (const statement of migration.statements) {
          db.exec(statement);
        }
      }
      return db;
    };

    // 1. dispose() waits boundedly for an in-flight compaction finishing within terminationTimeoutMs
    const db1 = createLocalDb();
    let releaseQuick: (() => void) | undefined;
    let quickEnteredResolve: (() => void) | undefined;
    const quickEntered = new Promise<void>((resolve) => {
      quickEnteredResolve = resolve;
    });
    const harness1 = createScriptedOarAdapter({
      sessionCapabilities: async () => ({
        mcpTransports: ['stdio', 'http'],
        manualCompaction: { kind: 'supported', activeTurn: 'reject' }
      }),
      turn: async (turn) => {
        turn.say('seeded-1');
      },
      wrapSession: (session) =>
        ({
          ...session,
          async compact() {
            quickEnteredResolve?.();
            await new Promise<void>((resolve) => {
              releaseQuick = resolve;
            });
            return {
              kind: 'completed',
              request: { kind: 'request', seq: 1 },
              frame: { kind: 'frame', seq: 2 }
            } as unknown as Awaited<ReturnType<NonNullable<Session['compact']>>>;
          }
        }) as Session
    });
    const mod1 = createRuntimeModule({
      database: db1 as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data1'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness1.adapter,
      terminationTimeoutMs: 500
    });
    expect((mod1.nativeSessions as { compactSession?: unknown }).compactSession).toBeUndefined();
    const inst1 = await mod1.installations.register({ kind: 'codex', executablePath: codexBin });
    const start1 = await mod1.executions.start({
      operationId: randomUUID(),
      runtimeId: inst1.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'seed session 1' }
    });
    await waitFor(
      () => mod1.executions.observe(start1.executionId!),
      (s) => s.state === 'succeeded'
    );
    const quickOpId = randomUUID();
    const quickOutcome = mod1.executions
      .compactSession!({
        runtimeId: inst1.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: start1.nativeSessionRef!,
        settings: baseSettings(),
        operationId: quickOpId
      })
      .then(
        (receipt) => ({ settled: 'resolved' as const, receipt }),
        (error) => ({ settled: 'rejected' as const, error })
      );
    await quickEntered;
    setTimeout(() => releaseQuick?.(), 25);
    await mod1.close();
    const quickSettled = await quickOutcome;
    expect(quickSettled.settled).toBe('resolved');
    const rowQuick = db1
      .prepare('SELECT status FROM runtime_compaction_operations WHERE operation_id = ?')
      .get(quickOpId) as { status: string } | undefined;
    expect(rowQuick?.status).toBe('completed');
    db1.close();

    // 2. Hung compaction exceeding terminationTimeoutMs converges to 'unconfirmed'/'runtime_closed' before close,
    //    and resolving late after DB closure performs zero late DB writes.
    const db2 = createLocalDb();
    let releaseHung: (() => void) | undefined;
    let hungEnteredResolve: (() => void) | undefined;
    const hungEntered = new Promise<void>((resolve) => {
      hungEnteredResolve = resolve;
    });
    const harness2 = createScriptedOarAdapter({
      sessionCapabilities: async () => ({
        mcpTransports: ['stdio', 'http'],
        manualCompaction: { kind: 'supported', activeTurn: 'reject' }
      }),
      turn: async (turn) => {
        turn.say('seeded-2');
      },
      wrapSession: (session) =>
        ({
          ...session,
          async compact() {
            hungEnteredResolve?.();
            await new Promise<void>((resolve) => {
              releaseHung = resolve;
            });
            return {
              kind: 'completed',
              request: { kind: 'request', seq: 1 },
              frame: { kind: 'frame', seq: 2 }
            } as unknown as Awaited<ReturnType<NonNullable<Session['compact']>>>;
          }
        }) as Session
    });
    const mod2 = createRuntimeModule({
      database: db2 as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data2'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness2.adapter,
      terminationTimeoutMs: 60
    });
    const inst2 = await mod2.installations.register({ kind: 'codex', executablePath: codexBin });
    const start2 = await mod2.executions.start({
      operationId: randomUUID(),
      runtimeId: inst2.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'seed session 2' }
    });
    await waitFor(
      () => mod2.executions.observe(start2.executionId!),
      (s) => s.state === 'succeeded'
    );

    const hungOpId = randomUUID();
    const compactOutcome = mod2.executions
      .compactSession!({
        runtimeId: inst2.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: start2.nativeSessionRef!,
        settings: baseSettings(),
        operationId: hungOpId
      })
      .then(
        (receipt) => ({ settled: 'resolved' as const, receipt }),
        (error) => ({ settled: 'rejected' as const, error })
      );
    await hungEntered;

    await mod2.close();
    const rowAtClose = db2
      .prepare('SELECT status, reason_code FROM runtime_compaction_operations WHERE operation_id = ?')
      .get(hungOpId) as { status: string; reason_code: string | null } | undefined;
    expect(rowAtClose).toEqual({ status: 'unconfirmed', reason_code: 'runtime_closed' });

    // Close DB now BEFORE releasing the hung compact promise so any late write would crash!
    db2.close();
    releaseHung!();
    const finalOutcome = await compactOutcome;
    expect(finalOutcome.settled).toBe('rejected');
    expect((finalOutcome as { settled: 'rejected'; error: { reasonCode?: string } }).error.reasonCode).toBe(
      'runtime_closed'
    );
  });

  it('DSX1-R1-08 (Post-R3): preserves A -> B -> A contextUsage oscillations under constant non-zero token delta and zero-delta usage frames', async () => {
    const root = trackedDir('workbench-dsx1-postr3-usage-');
    const ws = workspace(root, 'ws');
    const db = createRuntimeDb();

    let ctxTokens = 1_200;
    const ctxWindow = 200_000;
    let currentTotals = {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0
    };
    let finishTurn: (() => void) | undefined;
    let turnStartedResolve: (() => void) | undefined;
    const turnStarted = new Promise<void>((resolve) => {
      turnStartedResolve = resolve;
    });
    let capturedObserver: ((event: Event) => void) | undefined;

    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        turnStartedResolve?.();
        await new Promise<void>((resolve) => {
          finishTurn = resolve;
        });
        turn.say('done');
      },
      wrapSession: (session) =>
        ({
          ...session,
          events(observer, eventOpts) {
            capturedObserver = observer;
            return session.events(observer, eventOpts);
          },
          usage: () => ({
            seq: 1,
            value: { total: currentTotals }
          }),
          contextUsage: () => ({
            seq: 1,
            value: { tokens: ctxTokens, contextWindow: ctxWindow, percent: 1 }
          })
        }) as Session
    });

    const mod = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'data'),
      discovery: createEmptyDiscovery(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      secretReader: nullSecrets,
      oarAdapter: harness.adapter
    });
    modulesToClose.push(mod);

    const codexBin = path.join(root, 'codex');
    writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const inst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });

    // Turn 1: constant non-zero token delta (input: 100, output: 20 above 0 baseline) while contextUsage oscillates A (1_200) -> B (15_400) -> A (1_200)
    const start1 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: inst.runtimeId,
      workspaceDirectory: ws,
      settings: baseSettings(),
      input: { kind: 'message', text: 'constant-delta oscillation' }
    });
    await turnStarted;
    await waitFor(
      () => capturedObserver,
      (obs): obs is (event: Event) => void => typeof obs === 'function'
    );

    currentTotals = {
      input: 100,
      output: 20,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 120
    };
    const emitConstantUsage = (seq: number) => {
      capturedObserver!({
        kind: 'usage',
        seq,
        sessionId: start1.nativeSessionRef!.sessionId,
        agentPath: [],
        usage: { tokens: currentTotals, total: currentTotals }
      } as unknown as Event);
    };

    emitConstantUsage(200); // A (1_200)
    await waitFor(
      () => mod.executions.events(start1.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 1
    );

    ctxTokens = 15_400;
    emitConstantUsage(201); // B (15_400)
    await waitFor(
      () => mod.executions.events(start1.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 2
    );

    // Return back to A (1_200) with IDENTICAL fixedTotals! Must NOT be swallowed by UNIQUE(native_event_id)!
    ctxTokens = 1_200;
    emitConstantUsage(202); // A (1_200)
    await waitFor(
      () => mod.executions.events(start1.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 3
    );

    finishTurn!();
    await waitFor(
      () => mod.executions.observe(start1.executionId!),
      (s) => s.state === 'succeeded'
    );
    const events1 = await mod.executions.events(start1.executionId!, 0, 50);
    const series1 = events1.events
      .filter((e) => e.kind === 'usage')
      .map((e) => ({
        contextTokens: e.data.contextTokens,
        output: (e.data as { output?: number }).output
      }));
    expect(series1).toEqual([
      { contextTokens: 1_200, output: 20 },
      { contextTokens: 15_400, output: 20 },
      { contextTokens: 1_200, output: 20 }
    ]);

    // Turn 2: genuine zero-delta oscillation A (800) -> B (4_000) -> A (800)
    // (session totals remain equal to baselineUsage from start1 across the entire turn)
    ctxTokens = 800;
    capturedObserver = undefined;
    finishTurn = undefined;
    const turn2Started = new Promise<void>((resolve) => {
      turnStartedResolve = resolve;
    });
    const start2 = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: inst.runtimeId,
      workspaceDirectory: ws,
      nativeSessionRef: start1.nativeSessionRef!,
      settings: baseSettings(),
      input: { kind: 'message', text: 'zero-delta oscillation' }
    });
    await turn2Started;
    await waitFor(
      () => capturedObserver,
      (obs): obs is (event: Event) => void => typeof obs === 'function'
    );

    const emitZeroUsage = (seq: number) => {
      capturedObserver!({
        kind: 'usage',
        seq,
        sessionId: start2.nativeSessionRef!.sessionId,
        agentPath: [],
        usage: { tokens: { input: 0, output: 0 } }
      } as unknown as Event);
    };

    emitZeroUsage(300);
    await waitFor(
      () => mod.executions.events(start2.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 1
    );
    ctxTokens = 4_000;
    emitZeroUsage(301);
    await waitFor(
      () => mod.executions.events(start2.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 2
    );
    ctxTokens = 800;
    emitZeroUsage(302);
    await waitFor(
      () => mod.executions.events(start2.executionId!, 0, 50),
      (page) => page.events.filter((e) => e.kind === 'usage').length === 3
    );

    finishTurn!();
    await waitFor(
      () => mod.executions.observe(start2.executionId!),
      (s) => s.state === 'succeeded'
    );
    const events2 = await mod.executions.events(start2.executionId!, 0, 50);
    expect(events2.events.filter((e) => e.kind === 'usage').map((e) => e.data.contextTokens)).toEqual([
      800,
      4_000,
      800
    ]);
  });
});


describe('DOGFOOD DF-01 native plan permission mapping', () => {
  it('maps plan to native read-only flags without prompt injection', () => {
    expect(resolvePermissionModeSessionConfig('opencode', 'plan', false, {})).toEqual({
      env: { OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' }
    });
    expect(
      resolvePermissionModeSessionConfig('opencode', 'full-access', false, {})
    ).toEqual({
      env: { OPENCODE_CONFIG_CONTENT: '{"default_agent":"build"}' }
    });
    expect(
      resolvePermissionModeSessionConfig('opencode', 'full-access', true, {})
    ).toEqual({
      env: { OPENCODE_CONFIG_CONTENT: '{"default_agent":"plan"}' }
    });
    expect(
      resolvePermissionModeSessionConfig('opencode', 'plan', false, { env: [] })
    ).toEqual({});
    for (const kind of ['antigravity', 'pi'] as const) {
      const config = resolvePermissionModeSessionConfig(kind, 'plan', false, {});
      expect(config.disallowedTools?.length).toBeGreaterThan(0);
      expect(config.launchArgs).toBeUndefined();
      expect(
        resolvePermissionModeSessionConfig(kind, 'plan', false, {
          disallowedTools: []
        })
      ).toEqual({});
    }
  });
});

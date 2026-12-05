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
  type RuntimeDatabase,
  type RuntimeDiscoveryService,
  type RuntimeModule,
  type RuntimeSecretReader
} from '../src/index.js';
import { manualCompactionForOar, permissionModesForOar } from '../src/installations.js';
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
        expectedModes: ['full-access'],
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
        expectedModes: ['full-access'],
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
    for (const p of [codexBin, claudeBin, opencodeBin]) {
      writeFileSync(p, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    const codexInst = await mod.installations.register({ kind: 'codex', executablePath: codexBin });
    const claudeInst = await mod.installations.register({ kind: 'claude', executablePath: claudeBin });
    const opencodeInst = await mod.installations.register({
      kind: 'opencode',
      executablePath: opencodeBin
    });

    // 1. Fail-closed on unsupported permissionMode before openSession (both prepare throw & start rejected receipt)
    await expect(
      mod.nativeSessions.prepare({
        runtimeId: opencodeInst.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: baseSettings({ permissionMode: 'plan' })
      })
    ).rejects.toMatchObject({ code: 'runtime_unavailable', reasonCode: 'permission_mode_unsupported' });

    const rejectedOpencode = await mod.executions.start({
      operationId: randomUUID(),
      runtimeId: opencodeInst.runtimeId,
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
    expect(claudeBuilderOpen.options.userConfiguration).toBe('exclude');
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
    expect(RUNTIME_SCHEMA_VERSION).toBe(15);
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

    // 3. Unsupported runtime fails closed with compaction_unsupported
    await expect(
      mod.executions.compactSession!({
        runtimeId: opencodeInst.runtimeId,
        workspaceDirectory: ws,
        nativeSessionRef: { runtimeId: opencodeInst.runtimeId, sessionId: 'sess-opencode' },
        settings: baseSettings(),
        operationId: randomUUID()
      })
    ).rejects.toMatchObject({ reasonCode: 'compaction_unsupported' });

    // 4. Cold-open resume path on OarNativeSessionService.compactSession after disposing live handle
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
});

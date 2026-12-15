import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  chatMigrations,
  createChatModule,
  type ChatCatalogPort,
  type ChatDatabase,
  type ChatModule,
  type ChatRuntimePort
} from '@sidera/chat';
import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { CliAuthManager } from '../src/cli/auth.js';
import {
  DispatchCoordinator,
  findDisallowedPaths,
  inspectPrimaryMainBranchWorktree,
  matchesAllowPath,
  normalizeAllowPaths,
  SERVER_CLI_MIGRATIONS
} from '../src/cli/dispatch-coordinator.js';
import { runSideraCli } from '../src/cli/runner.js';
import { getBuiltinSkillGuide } from '../src/cli/skills-guides.js';
import { CLI_COMMAND_SPECS } from '../src/cli/specs.js';
import { UiEventBus } from '../src/cli/ui-events.js';
import { openDatabase } from '../src/storage/database.js';

const openApps: SideraApp[] = [];
const openChatModules: ChatModule[] = [];
const openDbs: Database.Database[] = [];
const tempDirs: string[] = [];

function tempDir(prefix = 'sidera-d1-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => undefined);
  }
  while (openChatModules.length > 0) {
    await openChatModules.pop()!.close().catch(() => undefined);
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim();
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# D1 Repo\n', 'utf8');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'dev@sidera.invalid']);
  git(repoDir, ['config', 'user.name', 'Sidera Dev']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  return realpathSync(repoDir);
}

type PromptDecision =
  | { readonly kind: 'completed'; readonly reply: string }
  | { readonly kind: 'hold' };

interface CapturedPrompt {
  readonly sessionId: string;
  readonly input: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly appendSystemPrompt?: string;
}

function createFakeOarAdapter(
  onPrompt: (input: string, env: Readonly<Record<string, string | undefined>>) => PromptDecision = () => ({
    kind: 'completed',
    reply: 'ok'
  })
) {
  const prompts: CapturedPrompt[] = [];
  const held = new Map<string, (reply: string) => void>();

  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (_kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: '0.175.0'
    }),
    sessionCapabilities: async () => ({
      mcpTransports: ['stdio', 'http'],
      steer: true,
      images: true,
      permissionModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit']
    }),
    refusedSessionOptions: async () => ({}),
    credentialsOf: async () => undefined,
    authStatus: async () => ({ kind: 'logged_in', source: 'synthetic' }),
    providers: async () =>
      [{ id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model' }]
    }),
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOptions) => {
      const opts = sessionOptions as {
        readonly cwd: string;
        readonly resume?: string;
        readonly env?: Record<string, string | undefined>;
        readonly appendSystemPrompt?: string;
      };
      const env = opts.env ?? {};
      const sessionId = opts.resume ?? randomUUID();
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        for (const listener of listeners) {
          listener({ seq, timestamp: Date.now(), sessionId, agentPath: [], ...event });
        }
      };
      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: 'default-model' }),
        effort: () => ({ value: undefined }),
        usage: () => ({ value: {} }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(input: string, promptOpts?: { inputId?: string }) {
          prompts.push({
            sessionId,
            input,
            cwd: opts.cwd,
            env,
            ...(opts.appendSystemPrompt === undefined
              ? {}
              : { appendSystemPrompt: opts.appendSystemPrompt })
          });
          const inputId = promptOpts?.inputId ?? randomUUID();
          const decision = onPrompt(input, env);
          if (decision.kind === 'hold') {
            queueMicrotask(() => {
              emit({ kind: 'turn_active', inputIds: [inputId] });
            });
            held.set(sessionId, (reply: string) => {
              emit({ kind: 'text_delta', text: reply });
              emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
            });
          } else {
            queueMicrotask(() => {
              emit({ kind: 'turn_active', inputIds: [inputId] });
              emit({ kind: 'text_delta', text: decision.reply });
              emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
            });
          }
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          held.delete(sessionId);
          return { kind: 'aborted' as const };
        },
        async setModel() {},
        async setEffort() {},
        async compact() {
          return { kind: 'compacted' as const };
        },
        async close() {
          held.delete(sessionId);
        }
      } as never;
    }
  };

  return {
    adapter,
    prompts,
    resolveHeld(sessionId: string, reply = 'done'): void {
      const fn = held.get(sessionId);
      if (fn !== undefined) {
        held.delete(sessionId);
        fn(reply);
      }
    }
  };
}

async function runCli(
  argv: readonly string[],
  dataDir: string,
  env?: NodeJS.ProcessEnv
): Promise<{
  readonly code: number;
  readonly data?: any;
  readonly error?: { readonly code: string; readonly message: string; readonly httpStatus?: number };
  readonly rawStdout: string;
  readonly rawStderr: string;
}> {
  let out = '';
  let err = '';
  const code = await runSideraCli(['--json', '--data-dir', dataDir, ...argv], {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    ...(env === undefined ? {} : { env })
  });
  let parsedOut: any;
  let parsedErr: any;
  try {
    parsedOut = out.trim() ? JSON.parse(out) : undefined;
  } catch {
    // ignore
  }
  try {
    parsedErr = err.trim() ? JSON.parse(err) : undefined;
  } catch {
    // ignore
  }
  return {
    code,
    data: parsedOut?.data,
    error: parsedErr?.error,
    rawStdout: out,
    rawStderr: err
  };
}

function makeAgentEnv(
  sidera: SideraApp,
  chatId: string,
  roleId: string,
  workspaceDirectory: string,
  orchestrationDepth: number,
  dispatchId?: string
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    SIDERA_AGENT_MANAGED: '1',
    SIDERA_URL: sidera.cliAuth.baseUrl,
    SIDERA_CALLER_TOKEN: sidera.cliAuth.mintAgentSessionToken({
      chatId,
      roleId,
      workspaceDirectory,
      orchestrationDepth,
      ...(dispatchId === undefined ? {} : { dispatchId })
    }),
    SIDERA_CHAT_ID: chatId,
    ...(dispatchId === undefined ? {} : { SIDERA_DISPATCH_ID: dispatchId })
  };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  timeoutMs = 5_000,
  intervalMs = 20
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined>;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

async function setupServer(options: {
  readonly quietWindowMs?: number;
  readonly onPrompt?: (input: string, env: Readonly<Record<string, string | undefined>>) => PromptDecision;
} = {}) {
  const dataDir = tempDir('sidera-d1-data-');
  const repoDir = initGitRepo(path.join(tempDir('sidera-d1-repo-'), 'project'));
  const fakeBin = path.join(tempDir('sidera-d1-bin-'), 'codex');
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fake = createFakeOarAdapter(options.onPrompt);
  const sidera = await createSideraApp({
    dataDir,
    projectRoots: [repoDir],
    runtimeOarAdapter: fake.adapter,
    chatPollIntervalMs: 15,
    dispatchQuietWindowMs: options.quietWindowMs ?? 40,
    chatTitleSummarizer: null
  });
  openApps.push(sidera);
  await sidera.app.listen({ host: '127.0.0.1', port: 0 });

  const inst = await sidera.modules.runtime.installations.register({
    kind: 'codex',
    executablePath: fakeBin
  });
  const rc = await sidera.modules.catalog.service.createRuntimeConfig({
    name: 'Codex RC',
    runtimeId: inst.runtimeId,
    authSource: 'native_current',
    model: { providerId: 'codex', modelId: 'default-model' }
  });
  const managerRole = await sidera.modules.catalog.service.createRole({
    name: 'Manager',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    studioAuthority: true,
    instructions: 'Coordinate project work.'
  });
  const coderRole = await sidera.modules.catalog.service.createRole({
    name: 'Coder',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    studioAuthority: false,
    instructions: 'Implement changes cleanly.'
  });
  const reviewerRole = await sidera.modules.catalog.service.createRole({
    name: 'Reviewer',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'plan',
    studioAuthority: false,
    instructions: 'Audit diffs strictly read-only.'
  });
  const verifierRole = await sidera.modules.catalog.service.createRole({
    name: 'Verifier',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    studioAuthority: false,
    instructions: 'Verify acceptance criteria.'
  });

  return {
    dataDir,
    repoDir,
    sidera,
    fake,
    rc,
    managerRole,
    coderRole,
    reviewerRole,
    verifierRole
  };
}

describe('ORCHESTRATION-BUS-V1 backend', () => {
  it('adds zero new CLI command names, exposes optional dispatch flags, and documents them in guides', async () => {
    const dispatchCommands = CLI_COMMAND_SPECS.filter((s) => s.command.startsWith('dispatch '))
      .map((s) => s.command)
      .sort();
    expect(dispatchCommands).toEqual([
      'dispatch ask',
      'dispatch done',
      'dispatch list',
      'dispatch read',
      'dispatch reply',
      'dispatch send',
      'dispatch show',
      'dispatch start',
      'dispatch stop'
    ]);

    const startSpec = CLI_COMMAND_SPECS.find((s) => s.command === 'dispatch start')!;
    expect(startSpec.flags.map((f) => f.name)).toEqual(
      expect.arrayContaining(['--allow-paths', '--auto-review'])
    );
    const askSpec = CLI_COMMAND_SPECS.find((s) => s.command === 'dispatch ask')!;
    expect(askSpec.flags.map((f) => f.name)).toContain('--reason');
    const replySpec = CLI_COMMAND_SPECS.find((s) => s.command === 'dispatch reply')!;
    expect(replySpec.flags.map((f) => f.name)).toContain('--add-allow-paths');

    const dataDir = tempDir('sidera-d1-cli-');
    const badAuto = await runCli(
      ['dispatch', 'start', '--title', 'X', '--spec', 'Y', '--auto-review', 'bogus'],
      dataDir
    );
    expect(badAuto.code).toBe(2);
    const badReason = await runCli(
      ['dispatch', 'ask', '--question', 'Q', '--reason', 'bogus'],
      dataDir
    );
    expect(badReason.code).toBe(2);

    const cliGuide = getBuiltinSkillGuide('sidera-cli')?.content ?? '';
    const orchGuide = getBuiltinSkillGuide('orchestration')?.content ?? '';
    expect(cliGuide).toContain('--allow-paths');
    expect(cliGuide).toContain('--auto-review');
    expect(cliGuide).toContain('--reason');
    expect(cliGuide).toContain('--add-allow-paths');
    expect(orchGuide).toContain('mandate_scope_exceeded');
    expect(orchGuide).toContain('coordinator_main_branch_write_protected');
  });

  it('migrates v3 -> v4 cleanly, validates allowPaths, and matches globs without ReDoS', () => {
    const dbDir = tempDir('sidera-d1-mig-');
    const preV4 = SERVER_CLI_MIGRATIONS.filter(
      (m) => m.id !== '0004-cli-dispatch-mandate-and-outbox'
    );
    const first = openDatabase({
      dataDir: dbDir,
      migrations: [{ module: 'server', migrations: preV4 }]
    });
    const ts = '2026-12-15T10:00:00.000Z';
    first.db
      .prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES ('dsp_v3', ?, ?, 'Legacy', 'spec', '/tmp', 'feat/old', 0, 'done', 1, 2, '[]', ?, ?)`
      )
      .run(randomUUID(), randomUUID(), ts, ts);
    first.close();

    const upgraded = openDatabase({
      dataDir: dbDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    try {
      const coord = new DispatchCoordinator({
        db: upgraded.db,
        chat: {
          service: {
            subscribeRecords: () => () => undefined,
            read: async () => ({ chatId: randomUUID(), status: 'archived', settings: {}, queuePaused: false }),
            submit: async () => ({ inputId: randomUUID(), status: 'accepted' })
          }
        } as never,
        cliAuth: new CliAuthManager({ dataDir: dbDir }),
        uiEvents: new UiEventBus(),
        quietWindowMs: 500
      });
      const legacy = coord.getDispatch('dsp_v3');
      expect(legacy?.mandate).toBeNull();
      expect(legacy?.pendingQuestionReason).toBeNull();
      coord.start();
      const backfilled = upgraded.db
        .prepare('SELECT dispatch_id, wakeup_seq, priority FROM server_cli_wakeup_outbox WHERE dispatch_id = ?')
        .get('dsp_v3') as { dispatch_id: string; wakeup_seq: number; priority: number } | undefined;
      expect(backfilled).toEqual({ dispatch_id: 'dsp_v3', wakeup_seq: 2, priority: 2 });
      coord.close();
    } finally {
      upgraded.close();
    }

    expect(normalizeAllowPaths(['./src\\a//**', 'docs/readme.md', 'src/a/**'])).toEqual([
      'src/a/**',
      'docs/readme.md'
    ]);
    for (const bad of ['/etc/passwd', '../escape', 'a/../b', 'C:/Windows', '.', '..', 'a\nb']) {
      expect(() => normalizeAllowPaths([bad])).toThrow(/invalid|relative|cannot/i);
    }

    expect(matchesAllowPath('src/a.ts', 'src/a.ts')).toBe(true);
    expect(matchesAllowPath('src/a.ts.bak', 'src/a.ts')).toBe(false);
    expect(matchesAllowPath('src/a.ts', 'src/')).toBe(true);
    expect(matchesAllowPath('src2/a.ts', 'src/')).toBe(false);
    expect(matchesAllowPath('src/sub/a.ts', 'src/**')).toBe(true);
    expect(matchesAllowPath('src', 'src/**')).toBe(false);
    expect(matchesAllowPath('src/a.ts', 'src/*.ts')).toBe(true);
    expect(matchesAllowPath('src/sub/a.ts', 'src/*.ts')).toBe(false);
    expect(matchesAllowPath('a/b.ts', 'a/**/b.ts')).toBe(true);
    expect(matchesAllowPath('a/x/y/b.ts', 'a/**/b.ts')).toBe(true);
    expect(matchesAllowPath('a/b/c.ts', 'a/**/b/**')).toBe(true);
    expect(matchesAllowPath('a/b', 'a/**/b/**')).toBe(false);
    expect(matchesAllowPath('anything.txt', '**')).toBe(true);
    expect(findDisallowedPaths(['src/ok.ts', 'other/bad.ts'], ['src/**'])).toEqual(['other/bad.ts']);

    const start = Date.now();
    const evilPattern = `${'**/'.repeat(20)}end.ts`;
    const evilPath = `${'a/'.repeat(40)}nope.ts`;
    expect(matchesAllowPath(evilPath, evilPattern)).toBe(false);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('merges callerInjection.appendInstructions in @sidera/chat without mutating catalog settings', async () => {
    const root = tempDir('sidera-d1-chat-');
    const db = new Database(':memory:');
    openDbs.push(db);
    for (const mig of chatMigrations) {
      for (const stmt of mig.statements) db.exec(stmt);
    }
    const roleId = randomUUID();
    const runtimeId = randomUUID();
    const execId = randomUUID();
    const originalInstructions = Object.freeze(['Base role instruction.']);
    const catalogSettings = Object.freeze({
      roleRevision: 1,
      scopeId: roleId,
      authSource: 'native_current' as const,
      model: { providerId: 'codex', modelId: 'gpt-5' },
      instructions: originalInstructions,
      skills: Object.freeze([]),
      mcp: Object.freeze([]),
      permissionMode: 'auto' as const
    });
    const catalog: ChatCatalogPort = {
      getRole: vi.fn(async () => ({
        roleId,
        revision: 1,
        name: 'Coder',
        description: '',
        archived: false,
        instructions: 'Base role instruction.',
        resources: [],
        missing: [],
        runnable: true,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z'
      })),
      resolveExecution: vi.fn(async () => ({
        role: { roleId, revision: 1 },
        runtimeId,
        scopeId: roleId,
        configHash: 'hash',
        fieldSources: {},
        runnable: true,
        missing: [],
        settings: catalogSettings
      }))
    };

    let startedSettings: { readonly instructions: readonly string[] } | undefined;
    const runtime: ChatRuntimePort = {
      start: vi.fn(async (req: { readonly settings: { readonly instructions: readonly string[] } }) => {
        startedSettings = req.settings;
        return { operationId: randomUUID(), status: 'accepted', executionId: execId };
      }),
      getOperation: vi.fn(),
      observe: vi.fn(async () => ({
        executionId: execId,
        runtimeId,
        state: 'succeeded',
        reasonCode: 'completed',
        lastEventSequence: 0,
        updatedAt: '2026-12-15T00:00:01.000Z'
      })),
      events: vi.fn(async () => ({ events: [], nextAfterSequence: 0, hasMore: false }))
    } as unknown as ChatRuntimePort;

    const mod = createChatModule({
      database: db as unknown as ChatDatabase,
      catalog,
      runtime,
      defaultWorkspaceDirectory: root,
      pollIntervalMs: 15,
      callerEnvironmentProvider: {
        resolveTurnEnvironment: () => ({
          sessionEnvironment: { SIDERA_COORDINATOR_MAIN_GUARD: '1' },
          appendInstructions: '<sidera_mandate_guard>Only src/**</sidera_mandate_guard>'
        })
      }
    });
    openChatModules.push(mod);

    const chat = await mod.service.create({ roleId });
    await mod.service.submit(chat.chatId, { inputId: randomUUID(), kind: 'message', text: 'go' });
    await waitFor(() => startedSettings !== undefined);
    await waitFor(async () => (await mod.service.read(chat.chatId)).currentInputId === undefined);

    expect(startedSettings?.instructions).toEqual([
      'Base role instruction.',
      '<sidera_mandate_guard>Only src/**</sidera_mandate_guard>'
    ]);
    expect(catalogSettings.instructions).toEqual(['Base role instruction.']);
  });

  it('enforces 4 fail-closed dispatch done gates, Hand-Back ask/reply --add-allow-paths, and mandate injection', async () => {
    const { dataDir, repoDir, sidera, fake, managerRole, coderRole } = await setupServer({
      quietWindowMs: 35,
      onPrompt: () => ({ kind: 'hold' })
    });
    const managerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager'
    });
    const mgrEnv = makeAgentEnv(sidera, managerChat.chatId, managerRole.roleId, repoDir, 0);

    // Invalid --allow-paths rejected with 400 invalid_request
    const badPath = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Bad',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/bad-paths',
        '--allow-paths',
        '../outside/**',
        '--spec',
        'nope'
      ],
      dataDir,
      mgrEnv
    );
    expect(badPath.code).toBe(1);
    expect(badPath.error?.code).toBe('invalid_request');
    expect(badPath.error?.httpStatus).toBe(400);

    // Create a linked task so Gate 4 (superseded) & planRevision are exercised
    const taskRes = await runCli(
      ['task', 'create', '--title', 'Scoped Work', '--project', repoDir],
      dataDir
    );
    expect(taskRes.code, taskRes.rawStderr).toBe(0);
    const taskId = String(taskRes.data.taskId);

    const startRes = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Scoped Feature',
        '--task',
        taskId,
        '--role',
        coderRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'feat/scoped-feature',
        '--allow-paths',
        'src/allowed/**,docs/note.md',
        '--spec',
        'Implement inside allowed paths only.'
      ],
      dataDir,
      mgrEnv
    );
    expect(startRes.code, startRes.rawStderr).toBe(0);
    const dispatchId = String(startRes.data.dispatchId);
    const workerChatId = String(startRes.data.workerChatId);
    const worktreePath = String(startRes.data.worktreePath);
    const baseSha = String(startRes.data.mandate.baseCommitSha);
    expect(baseSha).toBe(git(worktreePath, ['rev-parse', 'HEAD']));
    expect(startRes.data.mandate.allowPaths).toEqual(['src/allowed/**', 'docs/note.md']);
    expect(startRes.data.mandate.autoReview).toBe('none');
    expect(typeof startRes.data.mandate.planRevision).toBe('number');

    const workerPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === workerChatId)
    );
    expect(workerPrompt.input).toContain('## Immutable Mandate');
    expect(workerPrompt.input).toContain(baseSha);
    expect(workerPrompt.input).toContain('dispatch ask --reason scope_exceeded');
    expect(workerPrompt.appendSystemPrompt).toContain('<sidera_mandate_guard>');
    expect(workerPrompt.appendSystemPrompt).toContain('src/allowed/**');

    // Persisted catalog role was not mutated
    const persistedCoder = await sidera.modules.catalog.service.getRole({ roleId: coderRole.roleId });
    expect(persistedCoder.instructions).toBe('Implement changes cleanly.');

    const workerEnv = makeAgentEnv(sidera, workerChatId, coderRole.roleId, worktreePath, 1, dispatchId);

    // Gate 2: clean worktree, no new commits -> 409 no_commits_produced
    const noCommits = await runCli(
      ['dispatch', 'done', '--summary', 'nothing committed'],
      dataDir,
      workerEnv
    );
    expect(noCommits.code).toBe(1);
    expect(noCommits.error?.code).toBe('no_commits_produced');
    expect(noCommits.error?.httpStatus).toBe(409);

    // Gate 1: dirty worktree -> 409 dirty_worktree listing file/dir (--untracked-files=normal)
    mkdirSync(path.join(worktreePath, 'src', 'allowed'), { recursive: true });
    writeFileSync(path.join(worktreePath, 'src', 'allowed', 'untracked.ts'), 'export const x = 1;\n');
    const dirty = await runCli(['dispatch', 'done', '--summary', 'forgot commit'], dataDir, workerEnv);
    expect(dirty.code).toBe(1);
    expect(dirty.error?.code).toBe('dirty_worktree');
    expect(dirty.error?.httpStatus).toBe(409);
    expect(dirty.error?.message).toContain('src/');

    // Gate 3: commit touching out-of-scope file -> 409 mandate_scope_exceeded
    mkdirSync(path.join(worktreePath, 'src', 'extra'), { recursive: true });
    writeFileSync(path.join(worktreePath, 'src', 'extra', 'helper.ts'), 'export const h = 2;\n');
    git(worktreePath, ['add', '.']);
    git(worktreePath, ['commit', '-m', 'add allowed and extra']);
    const outOfScope = await runCli(
      ['dispatch', 'done', '--summary', 'touched extra'],
      dataDir,
      workerEnv
    );
    expect(outOfScope.code).toBe(1);
    expect(outOfScope.error?.code).toBe('mandate_scope_exceeded');
    expect(outOfScope.error?.httpStatus).toBe(409);
    expect(outOfScope.error?.message).toContain('src/extra/helper.ts');
    expect(outOfScope.error?.message).toContain('scope_exceeded');

    // Hand-Back via dispatch ask --reason scope_exceeded
    const askRes = await runCli(
      [
        'dispatch',
        'ask',
        '--reason',
        'scope_exceeded',
        '--question',
        'Need src/extra/helper.ts for shared helper'
      ],
      dataDir,
      workerEnv
    );
    expect(askRes.code, askRes.rawStderr).toBe(0);
    const questionId = String(askRes.data.questionId);
    expect(askRes.data.pendingQuestionReason).toBe('scope_exceeded');
    fake.resolveHeld(workerPrompt.sessionId, 'Asked manager.');

    // Wait for wakeup to manager containing [HAND-BACK · scope_exceeded] and --add-allow-paths hint
    const askWakeup = await waitFor(() =>
      fake.prompts.find(
        (p) =>
          p.env.SIDERA_CHAT_ID === managerChat.chatId &&
          p.input.includes('[HAND-BACK · scope_exceeded]')
      )
    );
    expect(askWakeup.input).toContain('--add-allow-paths "<paths>"');
    fake.resolveHeld(askWakeup.sessionId, 'Approving scope expansion.');

    // Invalid --add-allow-paths fails cleanly without answering question
    const badReply = await runCli(
      [
        'dispatch',
        'reply',
        '--id',
        questionId,
        '--body',
        'bad',
        '--add-allow-paths',
        '/abs/nope'
      ],
      dataDir,
      mgrEnv
    );
    expect(badReply.code).toBe(1);
    expect(badReply.error?.code).toBe('invalid_request');
    expect(badReply.error?.httpStatus).toBe(400);

    // Valid reply merges deduplicated paths and notifies worker
    const replyRes = await runCli(
      [
        'dispatch',
        'reply',
        '--id',
        questionId,
        '--body',
        'Approved for helper.',
        '--add-allow-paths',
        'src/extra/**,src/allowed/**'
      ],
      dataDir,
      mgrEnv
    );
    expect(replyRes.code, replyRes.rawStderr).toBe(0);
    expect(replyRes.data.dispatch.mandate.allowPaths).toEqual([
      'src/allowed/**',
      'docs/note.md',
      'src/extra/**'
    ]);
    expect(replyRes.data.dispatch.pendingQuestionReason).toBeNull();
    const repliedEvent = replyRes.data.dispatch.events.find((e: any) => e.kind === 'replied');
    expect(repliedEvent.addedAllowPaths).toEqual(['src/extra/**']);

    const workerReplyPrompt = await waitFor(() =>
      fake.prompts.find(
        (p) =>
          p.env.SIDERA_CHAT_ID === workerChatId && p.input.includes('Newly authorized allowPaths: src/extra/**')
      )
    );
    expect(workerReplyPrompt.input).toContain('Approved for helper.');

    // Gate 4: archive bound task -> 409 mandate_plan_superseded
    const archiveTask = await runCli(['task', 'update', taskId, '--archive'], dataDir);
    expect(archiveTask.code, archiveTask.rawStderr).toBe(0);
    const superseded = await runCli(['dispatch', 'done', '--summary', 'late'], dataDir, workerEnv);
    expect(superseded.code).toBe(1);
    expect(superseded.error?.code).toBe('mandate_plan_superseded');
    expect(superseded.error?.httpStatus).toBe(409);

    // Unarchive task -> dispatch done now passes all 4 gates!
    const unarchiveTask = await runCli(['task', 'update', taskId, '--unarchive'], dataDir);
    expect(unarchiveTask.code, unarchiveTask.rawStderr).toBe(0);
    const doneRes = await runCli(
      ['dispatch', 'done', '--summary', 'All scoped work committed'],
      dataDir,
      workerEnv
    );
    expect(doneRes.code, doneRes.rawStderr).toBe(0);
    expect(doneRes.data.status).toBe('done');
    fake.resolveHeld(workerReplyPrompt.sessionId, 'Done.');

    const doneWakeup = await waitFor(() =>
      fake.prompts.find(
        (p) =>
          p.env.SIDERA_CHAT_ID === managerChat.chatId &&
          p.input.includes(`DONE · ${dispatchId}`)
      )
    );
    expect(doneWakeup.input).toContain('All scoped work committed');

    // Legacy/unmandated dispatch still passes on dirty worktree with 0 new commits
    const legacyStart = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Legacy Unmandated',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/legacy-ok',
        '--spec',
        'Unmandated task'
      ],
      dataDir,
      mgrEnv
    );
    expect(legacyStart.code, legacyStart.rawStderr).toBe(0);
    writeFileSync(path.join(String(legacyStart.data.worktreePath), 'scratch.txt'), 'dirty');
    const legacyDone = await runCli(
      ['dispatch', 'done', '--dispatch', String(legacyStart.data.dispatchId), '--summary', 'ok'],
      dataDir
    );
    expect(legacyDone.code, legacyDone.rawStderr).toBe(0);
  });

  it('runs read-only auto-review relay (code+qa), holds parent wakeup until settled, and falls back when unconfigured', async () => {
    const { dataDir, repoDir, sidera, fake, managerRole, coderRole, reviewerRole, verifierRole } =
      await setupServer({
        quietWindowMs: 40,
        onPrompt: () => ({ kind: 'hold' })
      });
    const managerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager'
    });
    const mgrEnv = makeAgentEnv(sidera, managerChat.chatId, managerRole.roleId, repoDir, 0);

    // 1. No reviewer configured -> wakes manager immediately with [auto_review_skipped: no_reviewer_role_configured]
    const skipStart = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Skip Review',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/skip-rev',
        '--allow-paths',
        'a.txt',
        '--auto-review',
        'code',
        '--spec',
        'Write a.txt'
      ],
      dataDir,
      mgrEnv
    );
    expect(skipStart.code, skipStart.rawStderr).toBe(0);
    const skipDsp = String(skipStart.data.dispatchId);
    const skipWt = String(skipStart.data.worktreePath);
    writeFileSync(path.join(skipWt, 'a.txt'), 'hello\n');
    git(skipWt, ['add', 'a.txt']);
    git(skipWt, ['commit', '-m', 'add a.txt']);
    const skipDone = await runCli(
      ['dispatch', 'done', '--dispatch', skipDsp, '--summary', 'Added a.txt'],
      dataDir
    );
    expect(skipDone.code, skipDone.rawStderr).toBe(0);
    expect(skipDone.data.summary).toContain('[auto_review_skipped: no_reviewer_role_configured]');
    const skipWakeup = await waitFor(() =>
      fake.prompts.find(
        (p) => p.env.SIDERA_CHAT_ID === managerChat.chatId && p.input.includes(skipDsp)
      )
    );
    expect(skipWakeup.input).toContain('[auto_review_skipped: no_reviewer_role_configured]');
    fake.resolveHeld(skipWakeup.sessionId, 'ack');

    // 2. Configure reviewer + verifier in project roster and run --auto-review code+qa
    const convRes = await runCli(
      [
        'task',
        'conventions',
        '--project',
        repoDir,
        '--reviewer-role',
        reviewerRole.roleId,
        '--verifier-role',
        verifierRole.roleId
      ],
      dataDir
    );
    expect(convRes.code, convRes.rawStderr).toBe(0);

    const codeStart = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Relay Feature',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/relay',
        '--allow-paths',
        'b.txt',
        '--auto-review',
        'code+qa',
        '--spec',
        'Write b.txt'
      ],
      dataDir,
      mgrEnv
    );
    expect(codeStart.code, codeStart.rawStderr).toBe(0);
    const codeDsp = String(codeStart.data.dispatchId);
    const codeWt = String(codeStart.data.worktreePath);
    const baseSha = String(codeStart.data.mandate.baseCommitSha);
    writeFileSync(path.join(codeWt, 'b.txt'), 'relay\n');
    git(codeWt, ['add', 'b.txt']);
    git(codeWt, ['commit', '-m', 'add b.txt']);
    const headSha = git(codeWt, ['rev-parse', 'HEAD']);

    const mgrWakeupsBefore = fake.prompts.filter(
      (p) => p.env.SIDERA_CHAT_ID === managerChat.chatId
    ).length;

    const codeDone = await runCli(
      ['dispatch', 'done', '--dispatch', codeDsp, '--summary', 'Added b.txt'],
      dataDir
    );
    expect(codeDone.code, codeDone.rawStderr).toBe(0);
    const launchEv = codeDone.data.events.find((e: any) => e.kind === 'auto_review_launched');
    expect(launchEv?.reviewDispatchIds).toHaveLength(2);
    const [revDspId, qaDspId] = launchEv.reviewDispatchIds as [string, string];

    const revPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_DISPATCH_ID === revDspId)
    );
    const qaPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_DISPATCH_ID === qaDspId)
    );
    expect(revPrompt.input).toContain(`${baseSha}..${headSha}`);
    expect(revPrompt.input).toContain('Relay Feature');
    expect(revPrompt.input).toContain('ACCEPT');
    expect(revPrompt.cwd).toBe(codeWt);
    expect(qaPrompt.cwd).toBe(codeWt);

    // Both review chats are strictly permissionMode === 'plan' and autoReview === 'none'
    const revShow = await runCli(['dispatch', 'show', revDspId], dataDir);
    const qaShow = await runCli(['dispatch', 'show', qaDspId], dataDir);
    expect(revShow.data.workerChat.settings.permissionMode).toBe('plan');
    expect(qaShow.data.workerChat.settings.permissionMode).toBe('plan');
    expect(revShow.data.mandate.autoReview).toBe('none');
    expect(qaShow.data.mandate.autoReview).toBe('none');

    // Coding wakeup is HELD while both reviews are running
    await new Promise((r) => setTimeout(r, 120));
    expect(
      fake.prompts.filter((p) => p.env.SIDERA_CHAT_ID === managerChat.chatId)
    ).toHaveLength(mgrWakeupsBefore);

    // Finish first review -> still held until second review finishes!
    fake.resolveHeld(revPrompt.sessionId, 'ACCEPT: code diff matches mandate.');
    await waitFor(
      async () => (await runCli(['dispatch', 'show', revDspId], dataDir)).data?.status === 'done'
    );
    await new Promise((r) => setTimeout(r, 120));
    expect(
      fake.prompts.filter((p) => p.env.SIDERA_CHAT_ID === managerChat.chatId)
    ).toHaveLength(mgrWakeupsBefore);

    // Finish second review -> single coalesced wakeup with coding DONE + both review [DONE · auto_readonly_turn]!
    fake.resolveHeld(qaPrompt.sessionId, 'ACCEPT: verified b.txt.');
    const combinedWakeup = await waitFor(() => {
      const list = fake.prompts.filter((p) => p.env.SIDERA_CHAT_ID === managerChat.chatId);
      return list.length > mgrWakeupsBefore ? list[list.length - 1] : undefined;
    });
    expect(combinedWakeup.input).toContain('event_count="3"');
    expect(combinedWakeup.input).toContain(`DONE · ${codeDsp}`);
    expect(combinedWakeup.input).toContain(`[DONE · auto_readonly_turn] · ${revDspId}`);
    expect(combinedWakeup.input).toContain(`[DONE · auto_readonly_turn] · ${qaDspId}`);
    expect(combinedWakeup.input).toContain('ACCEPT: code diff matches mandate.');
    expect(combinedWakeup.input).toContain('ACCEPT: verified b.txt.');

    // No extra recursive review dispatch spawned
    await new Promise((r) => setTimeout(r, 100));
    const allDispatches = await runCli(['dispatch', 'list'], dataDir);
    expect(allDispatches.data).toHaveLength(4); // skip + code + rev + qa

    // 3. Stopping the only auto-review child releases the held parent coding dispatch instead of hanging
    const stopCodeStart = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Stop Review Child',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/stop-rev',
        '--allow-paths',
        'c.txt',
        '--auto-review',
        'code',
        '--spec',
        'Write c.txt'
      ],
      dataDir,
      mgrEnv
    );
    expect(stopCodeStart.code, stopCodeStart.rawStderr).toBe(0);
    const stopCodeDsp = String(stopCodeStart.data.dispatchId);
    const stopCodeWt = String(stopCodeStart.data.worktreePath);
    writeFileSync(path.join(stopCodeWt, 'c.txt'), 'stop\n');
    git(stopCodeWt, ['add', 'c.txt']);
    git(stopCodeWt, ['commit', '-m', 'add c.txt']);
    const stopCodeDone = await runCli(
      ['dispatch', 'done', '--dispatch', stopCodeDsp, '--summary', 'Added c.txt'],
      dataDir
    );
    expect(stopCodeDone.code, stopCodeDone.rawStderr).toBe(0);
    const childRevId = String(
      stopCodeDone.data.events.find((e: any) => e.kind === 'auto_review_launched')
        .reviewDispatchIds[0]
    );
    await waitFor(() => fake.prompts.some((p) => p.env.SIDERA_DISPATCH_ID === childRevId));
    const stopRev = await runCli(['dispatch', 'stop', childRevId], dataDir, mgrEnv);
    expect(stopRev.code, stopRev.rawStderr).toBe(0);
    await waitFor(async () => {
      const inputs = await sidera.modules.chat.service.inputs(managerChat.chatId, { limit: 20 });
      return inputs.some((i) => i.text.includes(`DONE · ${stopCodeDsp}`));
    });
  });

  it('orders outbox P1 before P2, settles strictly by watermark, and auto-flushes after presence TTL expiry', async () => {
    const dbDir = tempDir('sidera-d1-outbox-');
    const db = openDatabase({
      dataDir: dbDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const wDone = randomUUID();
    const wAsk = randomUUID();
    const wMid = randomUUID();
    const submitted: Array<{ readonly inputId: string; readonly text: string }> = [];
    const uiEvents = new UiEventBus();
    const parkedEvents: unknown[] = [];
    const unsub = uiEvents.subscribe((ev) => {
      if (ev.type === 'chats.changed' && ev.reason === 'inbox_parked') parkedEvents.push(ev);
    });

    let coordinator!: DispatchCoordinator;
    let injectedMidFlush = false;
    coordinator = new DispatchCoordinator({
      db: db.db,
      cliAuth: new CliAuthManager({ dataDir: dbDir }),
      uiEvents,
      quietWindowMs: 30,
      maxCoalesceWindowMs: 60,
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: 'Parent',
            status: 'active',
            queuePaused: false,
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }),
          submit: async (_chatId: string, input: { readonly inputId: string; readonly text: string }) => {
            submitted.push(input);
            if (!injectedMidFlush) {
              injectedMidFlush = true;
              // Insert a new arrival mid-flush (seq > deliveredThroughSeq)
              await coordinator.markDone({
                callerMode: 'agent_session',
                callerChatId: wMid,
                summary: 'Mid-flush arrival'
              });
            }
            return { inputId: input.inputId, status: 'accepted' };
          },
          readInput: async () => undefined,
          subscribeRecords: () => () => undefined
        }
      } as never
    });

    try {
      const ts = new Date().toISOString();
      const ins = db.db.prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'spec', ?, 'b', 0, 'running', 0, 0, '[]', ?, ?)`
      );
      ins.run('dsp_done_p2', parentId, wDone, 'Done P2', dbDir, ts, ts);
      ins.run('dsp_ask_p1', parentId, wAsk, 'Ask P1', dbDir, ts, ts);
      ins.run('dsp_mid', parentId, wMid, 'Mid Flush', dbDir, ts, ts);

      // Hold presence with short TTL
      const held = coordinator.reportHumanPresence(parentId, {
        active: true,
        reason: 'typing',
        ttlMs: 120
      });
      expect(held.humanHoldActive).toBe(true);
      expect(held.holdExpiresAt).not.toBeNull();

      // Enqueue P2 done first, then P1 design_conflict ask
      await coordinator.markDone({
        callerMode: 'agent_session',
        callerChatId: wDone,
        summary: 'P2 done'
      });
      await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: wAsk,
        reason: 'design_conflict',
        question: 'P1 conflict'
      });

      // Quiet window elapses while presence hold is active -> parked, 0 submitted
      await waitFor(() => parkedEvents.length >= 1, 1_000, 10);
      expect(submitted).toHaveLength(0);
      const inbox = coordinator.getInboxStatus(parentId);
      expect(inbox.parkedCount).toBe(2);
      expect(inbox.pendingItems.map((i) => i.dispatchId)).toEqual(['dsp_ask_p1', 'dsp_done_p2']);
      expect(inbox.pendingItems.map((i) => i.priority)).toEqual([1, 2]);
      expect(inbox.runningDispatchesCount).toBe(1);

      // After TTL expires, batch 1 delivers P1 before P2, and mid-flush arrival triggers batch 2!
      await waitFor(() => submitted.length >= 2, 2_000, 15);
      const batch1 = submitted[0]!.text;
      expect(batch1.indexOf('[HAND-BACK · design_conflict] · dsp_ask_p1')).toBeGreaterThan(-1);
      expect(batch1.indexOf('DONE · dsp_done_p2')).toBeGreaterThan(
        batch1.indexOf('[HAND-BACK · design_conflict] · dsp_ask_p1')
      );
      expect(batch1).not.toContain('dsp_mid');

      const batch2 = submitted[1]!.text;
      expect(batch2).toContain('DONE · dsp_mid');
      expect(batch2).toContain('Mid-flush arrival');
      expect(coordinator.getInboxStatus(parentId).parkedCount).toBe(0);

      // Reply rollback restores mandate_json, pending_question_reason, and outbox row
      const wRb = randomUUID();
      ins.run('dsp_rb', parentId, wRb, 'Rollback Ask', dbDir, ts, ts);
      const rbAsk = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: wRb,
        reason: 'scope_exceeded',
        question: 'Need extra file'
      });
      // Replace submit via a second coordinator on the same DB that fails submit to worker
      coordinator.close();
      const rbCoord = new DispatchCoordinator({
        db: db.db,
        cliAuth: new CliAuthManager({ dataDir: dbDir }),
        uiEvents,
        quietWindowMs: 500,
        chat: {
          service: {
            read: async (id: string) => ({
              chatId: id,
              roleId: randomUUID(),
              title: 'Worker',
              status: 'active',
              queuePaused: false,
              settings: {},
              revision: 1,
              createdAt: ts,
              updatedAt: ts
            }),
            submit: async () => {
              throw new Error('simulated_submit_failure');
            },
            subscribeRecords: () => () => undefined
          }
        } as never
      });
      try {
        await expect(
          rbCoord.replyToQuestion({
            callerMode: 'local_owner',
            questionId: rbAsk.questionId,
            body: 'approve',
            addAllowPaths: ['src/new/**']
          })
        ).rejects.toThrow('simulated_submit_failure');
        const restored = rbCoord.getDispatch('dsp_rb')!;
        expect(restored.status).toBe('waiting_answer');
        expect(restored.pendingQuestionReason).toBe('scope_exceeded');
        expect(restored.mandate).toBeNull();
        expect(restored.pendingWakeup).toBe(true);
        const restoredInbox = rbCoord.getInboxStatus(parentId);
        expect(restoredInbox.pendingItems.some((i) => i.dispatchId === 'dsp_rb')).toBe(true);
      } finally {
        rbCoord.close();
      }
    } finally {
      unsub();
      coordinator.close();
      db.close();
    }
  });

  it('exposes orchestration inbox/presence/flush HTTP endpoints with scoped auth and pass-through audit', async () => {
    const { dataDir, repoDir, sidera, fake, managerRole, coderRole, reviewerRole } =
      await setupServer({
        quietWindowMs: 30,
        onPrompt: () => ({ kind: 'hold' })
      });
    const managerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager A'
    });
    const otherManagerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager B'
    });
    const planTopChat = await sidera.modules.chat.service.create({
      roleId: reviewerRole.roleId,
      directory: repoDir,
      title: 'Plan Top',
      permissionMode: 'plan'
    });

    const mgrToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: managerChat.chatId,
      roleId: managerRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const otherMgrToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: otherManagerChat.chatId,
      roleId: managerRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const planToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: planTopChat.chatId,
      roleId: reviewerRole.roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });

    const startRes = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Worker 1',
        '--role',
        coderRole.roleId,
        '--branch',
        'feat/inbox-http',
        '--parent',
        managerChat.chatId,
        '--spec',
        'Do work'
      ],
      dataDir
    );
    expect(startRes.code, startRes.rawStderr).toBe(0);
    const dispatchId = String(startRes.data.dispatchId);
    const workerChatId = String(startRes.data.workerChatId);
    const workerToken = sidera.cliAuth.mintAgentSessionToken({
      chatId: workerChatId,
      roleId: coderRole.roleId,
      workspaceDirectory: String(startRes.data.worktreePath),
      orchestrationDepth: 1,
      dispatchId
    });

    // Invalid token -> 401
    const badTok = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': 'invalid' }
    });
    expect(badTok.statusCode).toBe(401);

    // Depth=1 worker -> 403 cli_orchestration_depth_exceeded
    const depthDenied = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': workerToken }
    });
    expect(depthDenied.statusCode).toBe(403);
    expect(depthDenied.json().error.code).toBe('cli_orchestration_depth_exceeded');

    // Cross-chat depth=0 manager -> 403 cli_caller_scope_denied
    const crossDenied = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': otherMgrToken }
    });
    expect(crossDenied.statusCode).toBe(403);
    expect(crossDenied.json().error.code).toBe('cli_caller_scope_denied');

    // Plan mode depth=0 agent: GET allowed, POST presence denied
    const planGet = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${planTopChat.chatId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': planToken }
    });
    expect(planGet.statusCode).toBe(200);
    expect(planGet.headers['cache-control']).toBe('no-store');
    const planPost = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/orchestration/presence',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': planToken
      },
      payload: { chatId: planTopChat.chatId, active: true, reason: 'typing' }
    });
    expect(planPost.statusCode).toBe(403);
    expect(planPost.json().error.code).toBe('cli_plan_mode_readonly');

    // Own depth=0 manager can GET inbox
    const ownGet = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1', 'x-sidera-cli-token': mgrToken }
    });
    expect(ownGet.statusCode).toBe(200);
    expect(ownGet.json().data.runningDispatchesCount).toBe(1);

    // Pass-through: human message to worker chat appends human_direct_message audit with 0 parent wakeup
    const workerMsgId = randomUUID();
    const directRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/chats/${workerChatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { inputId: workerMsgId, kind: 'message', text: 'Please tweak button padding.' }
    });
    expect(directRes.statusCode).toBe(202);
    // Duplicate replay does not duplicate audit event
    await sidera.app.inject({
      method: 'POST',
      url: `/api/chats/${workerChatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { inputId: workerMsgId, kind: 'message', text: 'Please tweak button padding.' }
    });
    const shownWorker = await runCli(['dispatch', 'show', dispatchId], dataDir);
    const directEvents = shownWorker.data.events.filter((e: any) => e.kind === 'human_direct_message');
    expect(directEvents).toHaveLength(1);
    expect(directEvents[0].inputId).toBe(workerMsgId);
    expect(directEvents[0].summary).toBe('Please tweak button padding.');

    // Loopback Web UI (no token): POST human message to top-level manager chat activates 15s hold
    const mgrMsgRes = await sidera.app.inject({
      method: 'POST',
      url: `/api/chats/${managerChat.chatId}/inputs`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { inputId: randomUUID(), kind: 'message', text: 'Hello manager' }
    });
    expect(mgrMsgRes.statusCode).toBe(202);
    const heldInbox = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(heldInbox.statusCode).toBe(200);
    expect(heldInbox.json().data.humanHoldActive).toBe(true);

    // Finish worker while manager hold is active -> parked, NOT submitted to manager
    await runCli(['dispatch', 'done', '--dispatch', dispatchId, '--summary', 'Worker finished'], dataDir);
    await new Promise((r) => setTimeout(r, 120));
    expect(
      fake.prompts.some(
        (p) =>
          p.env.SIDERA_CHAT_ID === managerChat.chatId && p.input.includes('<sidera_dispatch_wakeup')
      )
    ).toBe(false);
    const parkedInbox = await sidera.app.inject({
      method: 'GET',
      url: `/api/cli/orchestration/inbox?chatId=${managerChat.chatId}`,
      headers: { host: '127.0.0.1' }
    });
    expect(parkedInbox.json().data.parkedCount).toBe(1);

    // Flush inbox immediately via loopback Web UI (no token)
    const flushRes = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/orchestration/inbox/flush',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { chatId: managerChat.chatId }
    });
    expect(flushRes.statusCode).toBe(200);
    expect(flushRes.json().data.parkedCount).toBe(0);
    expect(flushRes.json().data.humanHoldActive).toBe(false);
    const managerInputs = await sidera.modules.chat.service.inputs(managerChat.chatId, { limit: 10 });
    expect(managerInputs.some((i) => i.text.includes(`DONE · ${dispatchId}`))).toBe(true);
  });

  it('enforces Option A main-branch Manager Coordinator guard (turn injection + CLI mechanical rejection)', async () => {
    const { dataDir, repoDir, sidera, fake, managerRole, coderRole, reviewerRole } =
      await setupServer({
        quietWindowMs: 40,
        onPrompt: () => ({ kind: 'hold' })
      });

    expect(await inspectPrimaryMainBranchWorktree(repoDir)).toEqual({ isMain: true, branch: 'main' });

    // Create a linked feature worktree
    const wtRes = await runCli(
      ['worktree', 'create', '--name', 'feat-guard', '--branch', 'feat/guard', '--repo', repoDir],
      dataDir
    );
    expect(wtRes.code, wtRes.rawStderr).toBe(0);
    const featWt = String(wtRes.data.path);
    expect(await inspectPrimaryMainBranchWorktree(featWt)).toEqual({ isMain: false, branch: 'feat/guard' });

    // 1. Manager on primary main worktree receives SIDERA_COORDINATOR_MAIN_GUARD=1 and instruction block
    const mgrMainChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoDir,
      title: 'Manager Main'
    });
    await sidera.modules.chat.service.submit(mgrMainChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'plan on main'
    });
    const mgrMainPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === mgrMainChat.chatId)
    );
    expect(mgrMainPrompt.env.SIDERA_COORDINATOR_MAIN_GUARD).toBe('1');
    expect(mgrMainPrompt.appendSystemPrompt).toContain('<sidera_coordinator_main_guard>');

    // 2. Manager on linked feature worktree does NOT get guard
    const mgrFeatChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: featWt,
      title: 'Manager Feat'
    });
    await sidera.modules.chat.service.submit(mgrFeatChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'work on feat'
    });
    const mgrFeatPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === mgrFeatChat.chatId)
    );
    expect(mgrFeatPrompt.env.SIDERA_COORDINATOR_MAIN_GUARD).toBeUndefined();
    expect(mgrFeatPrompt.appendSystemPrompt ?? '').not.toContain('<sidera_coordinator_main_guard>');

    // 3. Non-studioAuthority coder on main does NOT get guard unless bound as space.managerRoleId
    const coderMainChat = await sidera.modules.chat.service.create({
      roleId: coderRole.roleId,
      directory: repoDir,
      title: 'Coder Main'
    });
    await sidera.modules.chat.service.submit(coderMainChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'coder turn'
    });
    const coderMainPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === coderMainChat.chatId)
    );
    expect(coderMainPrompt.env.SIDERA_COORDINATOR_MAIN_GUARD).toBeUndefined();

    // Binding coderRole as space.managerRoleId enables the main-branch coordinator guard on a new chat
    const bindMgr = await runCli(
      ['task', 'conventions', '--project', repoDir, '--manager-role', coderRole.roleId],
      dataDir
    );
    expect(bindMgr.code, bindMgr.rawStderr).toBe(0);
    const boundCoderChat = await sidera.modules.chat.service.create({
      roleId: coderRole.roleId,
      directory: repoDir,
      title: 'Bound Coder Manager'
    });
    await sidera.modules.chat.service.submit(boundCoderChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'bound manager turn'
    });
    const boundCoderPrompt = await waitFor(() =>
      fake.prompts.find((p) => p.env.SIDERA_CHAT_ID === boundCoderChat.chatId)
    );
    expect(boundCoderPrompt.env.SIDERA_COORDINATOR_MAIN_GUARD).toBe('1');
    expect(boundCoderPrompt.appendSystemPrompt).toContain('<sidera_coordinator_main_guard>');

    // 4. Mechanical CLI rejection in handleStartDispatch for Manager agent_session targeting primary main
    const mgrEnv = makeAgentEnv(sidera, mgrMainChat.chatId, managerRole.roleId, repoDir, 0);
    const blockedExisting = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Direct Main Edit',
        '--role',
        coderRole.roleId,
        '--worktree',
        repoDir,
        '--spec',
        'Edit main directly'
      ],
      dataDir,
      mgrEnv
    );
    expect(blockedExisting.code).toBe(1);
    expect(blockedExisting.error?.code).toBe('coordinator_main_branch_write_protected');
    expect(blockedExisting.error?.httpStatus).toBe(409);

    const blockedNewMain = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'New Main Branch',
        '--role',
        coderRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'main',
        '--spec',
        'Edit main'
      ],
      dataDir,
      mgrEnv
    );
    expect(blockedNewMain.code).toBe(1);
    expect(blockedNewMain.error?.code).toBe('coordinator_main_branch_write_protected');
    expect(blockedNewMain.error?.httpStatus).toBe(409);

    // 5. Read-only --permission plan on main remains ALLOWED
    const allowedPlan = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Main ReadOnly Audit',
        '--role',
        reviewerRole.roleId,
        '--worktree',
        repoDir,
        '--permission',
        'plan',
        '--spec',
        'Inspect main read-only'
      ],
      dataDir,
      mgrEnv
    );
    expect(allowedPlan.code, allowedPlan.rawStderr).toBe(0);

    // 6. Coding dispatch on isolated feature branch remains ALLOWED
    const allowedFeat = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Isolated Feature',
        '--role',
        coderRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'feat/allowed-subtopic',
        '--spec',
        'Edit on branch'
      ],
      dataDir,
      mgrEnv
    );
    expect(allowedFeat.code, allowedFeat.rawStderr).toBe(0);
  });
});

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ChatModuleError } from '@sidera/chat';
import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { CliAuthManager, sharedLeaseFilename } from '../src/cli/auth.js';
import { DispatchCoordinator, SERVER_CLI_MIGRATIONS } from '../src/cli/dispatch-coordinator.js';
import { runSideraCli } from '../src/cli/runner.js';
import { UiEventBus } from '../src/cli/ui-events.js';
import { WorktreeManager } from '../src/cli/worktree-manager.js';
import { openDatabase } from '../src/storage/database.js';
import { WorkspaceRootRegistry } from '../src/workspace-root-registry.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix = 'sidera-cli-m2-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# SIDERA M2 Repo\n', 'utf8');
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir });
  return realpathSync(repoDir);
}

interface CapturedPromptInvocation {
  readonly kind: string;
  readonly sessionId: string;
  readonly input: string;
  readonly env: Readonly<Record<string, string | null | undefined>> | undefined;
}

interface FakeAdapterControl {
  readonly adapter: OarRuntimeAdapter;
  readonly prompts: CapturedPromptInvocation[];
  resolveHeldSession(sessionId: string, outcome?: 'completed' | 'failed'): void;
}

function createControllableOarAdapter(options: {
  readonly onPrompt?: (ctx: {
    readonly kind: string;
    readonly sessionId: string;
    readonly input: string;
    readonly env: Readonly<Record<string, string | null | undefined>> | undefined;
  }) => Promise<'complete' | 'hold' | 'fail' | void> | 'complete' | 'hold' | 'fail' | void;
  readonly onAbort?: (ctx: {
    readonly kind: string;
    readonly sessionId: string;
    readonly interruptTurn: () => void;
  }) => Promise<void> | void;
} = {}): FakeAdapterControl {
  const prompts: CapturedPromptInvocation[] = [];
  const heldSessions = new Map<
    string,
    (outcome: 'completed' | 'failed' | 'interrupted') => void
  >();

  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: kind === 'opencode' ? '2.4.3' : '0.175.0'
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
    providers: async () => [
      { id: 'codex', name: 'Codex', configured: true, source: 'synthetic' },
      { id: 'opencode', name: 'OpenCode', configured: true, source: 'synthetic' }
    ] as never,
    listModels: async (kind) => ({
      kind: 'ok',
      models: [
        {
          id: kind === 'opencode' ? 'opencode/default-model' : 'default-model',
          displayName: 'Default Model'
        }
      ]
    }),
    accountUsage: async () => undefined,
    openSession: async (kind, _installation, sessionOptions) => {
      const sessionId = sessionOptions.resume ?? randomUUID();
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        const full = {
          seq,
          timestamp: Date.now(),
          sessionId,
          agentPath: [],
          ...event
        };
        for (const l of listeners) l(full);
      };

      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: kind === 'opencode' ? 'opencode/default-model' : 'default-model' }),
        effort: () => ({ value: undefined }),
        usage: () => ({ value: {} }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(input: string, promptOpts?: { inputId?: string }) {
          const inputId = promptOpts?.inputId ?? randomUUID();
          prompts.push({
            kind,
            sessionId,
            input,
            env: sessionOptions.env
          });
          const action =
            (await options.onPrompt?.({
              kind,
              sessionId,
              input,
              env: sessionOptions.env
            })) ?? 'complete';

          const finishTurn = (outcome: 'completed' | 'failed' | 'interrupted') => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            if (outcome === 'completed') {
              emit({ kind: 'text_delta', text: `ok:${kind}` });
              emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
            } else if (outcome === 'interrupted') {
              emit({ kind: 'turn_ended', outcome: { kind: 'aborted' }, inputIds: [inputId] });
            } else {
              emit({
                kind: 'turn_ended',
                outcome: { kind: 'failed', reason: 'simulated worker failure' },
                inputIds: [inputId]
              });
            }
          };

          if (action === 'hold') {
            heldSessions.set(sessionId, finishTurn);
          } else if (action === 'fail') {
            queueMicrotask(() => finishTurn('failed'));
          } else {
            queueMicrotask(() => finishTurn('completed'));
          }
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          const heldFinish = heldSessions.get(sessionId);
          heldSessions.delete(sessionId);
          if (options.onAbort !== undefined) {
            await options.onAbort({
              kind,
              sessionId,
              interruptTurn: () => {
                heldFinish?.('interrupted');
              }
            });
          }
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async dispose() {
          heldSessions.delete(sessionId);
        }
      } as never;
    }
  };

  return {
    adapter,
    prompts,
    resolveHeldSession(sessionId, outcome = 'completed') {
      const resolver = heldSessions.get(sessionId);
      if (resolver !== undefined) {
        heldSessions.delete(sessionId);
        resolver(outcome);
      }
    }
  };
}

async function seedRole(
  workbench: SideraApp,
  adapterKind: 'codex' | 'opencode',
  binBaseDir: string,
  name = `Role-${adapterKind}`
): Promise<{ readonly runtimeId: string; readonly runtimeConfigId: string; readonly roleId: string }> {
  const runtime = await workbench.modules.runtime.installations.register({
    executablePath: path.join(binBaseDir, `bin-${adapterKind}-${name}`),
    kind: adapterKind
  });
  const cfg = await workbench.modules.catalog.service.createRuntimeConfig({
    name: `${adapterKind}-${name}-cfg`,
    runtimeId: runtime.runtimeId,
    authSource: 'native_current',
    model: {
      providerId: adapterKind === 'opencode' ? 'opencode' : 'codex',
      modelId: 'default-model'
    }
  });
  const role = await workbench.modules.catalog.service.createRole({
    name,
    description: 'CLI-M2 role',
    instructions: 'Follow CLI-M2 contract.',
    runtimeConfigId: cfg.runtimeConfigId,
    permissionMode: adapterKind === 'opencode' ? 'full-access' : 'auto'
  });
  return {
    runtimeId: runtime.runtimeId,
    runtimeConfigId: cfg.runtimeConfigId,
    roleId: role.roleId
  };
}

async function runCliJson(
  args: readonly string[],
  dataDir: string,
  options: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {}
): Promise<{
  readonly code: number;
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
  readonly error?: { readonly code: string; readonly message: string };
  readonly rawStdout: string;
  readonly rawStderr: string;
}> {
  let out = '';
  let err = '';
  const code = await runSideraCli([...args, '--data-dir', dataDir, '--json'], {
    env: options.env ?? { ...process.env },
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    }
  });
  const parsed = (err.trim() ? JSON.parse(err) : out.trim() ? JSON.parse(out) : {}) as {
    ok?: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  return {
    code,
    ok: parsed.ok === true,
    data: (parsed.data ?? {}) as Record<string, unknown>,
    ...(parsed.error === undefined ? {} : { error: parsed.error }),
    rawStdout: out,
    rawStderr: err
  };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  stepMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

describe('CLI-M2 WorktreeManager, DispatchCoordinator & Zero-Polling Coalescer', () => {
  it('WorktreeManager covers create/list/inspect, fail-closed checks, strict sandbox, spawn --no-parent depth, and safe rm guards', async () => {
    const dataDir = temporaryDirectory('sidera-m2-wt-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-wt-repo-'));
    const nonGitDir = temporaryDirectory('sidera-m2-nongit-');

    const fake = createControllableOarAdapter({
      onPrompt: async ({ sessionId }) => (sessionId ? 'hold' : 'complete')
    });
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      defaultHomeProjectRoot: false,
      persistUserWorkspaceRoots: false,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'unused',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const { roleId } = await seedRole(workbench, 'codex', dataDir, 'WorktreeEngineer');

    // Subscribe to /api/ui-events SSE stream to assert chats.changed & focus=false invariant.
    const sseEvents: Array<Record<string, unknown>> = [];
    const abortCtrl = new AbortController();
    const ssePump = (async () => {
      const res = await fetch(`${workbench.cliAuth.baseUrl}/api/ui-events`, {
        signal: abortCtrl.signal
      });
      if (!res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const block of buf.split('\n\n')) {
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (dataLine) {
            try {
              sseEvents.push(JSON.parse(dataLine.slice(6)));
            } catch {
              // ignore non-JSON
            }
          }
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
    })();

    try {
      // 0. Check agent-context & skills guides include worktree + dispatch specs.
      const ctxRes = await runCliJson(['agent-context'], dataDir);
      expect(ctxRes.code, ctxRes.rawStderr).toBe(0);
      const commands = (ctxRes.data.commands as Array<{ path: string }>).map((c) => c.path);
      expect(commands).toEqual(
        expect.arrayContaining([
          'worktree list',
          'worktree create',
          'worktree spawn',
          'worktree rm',
          'dispatch start',
          'dispatch done',
          'dispatch ask',
          'dispatch reply',
          'dispatch list',
          'dispatch show',
          'dispatch read',
          'dispatch send',
          'dispatch stop'
        ])
      );
      const guideRes = await runCliJson(['skills', 'get', 'orchestration'], dataDir);
      expect(guideRes.code).toBe(0);
      expect(String(guideRes.data.content)).toContain('sidera dispatch start');

      // 1. Fail-closed checks: non-git repo, bad --base, branch conflict
      const nonGitFail = await runCliJson(
        ['worktree', 'create', '--name', 'bad-repo', '--repo', nonGitDir],
        dataDir
      );
      expect(nonGitFail.code).toBe(1);
      expect(nonGitFail.error?.code).toBe('worktree_not_git_repo');

      const badBaseFail = await runCliJson(
        ['worktree', 'create', '--name', 'bad-base', '--base', 'refs/heads/no-such-branch', '--repo', repoDir],
        dataDir
      );
      expect(badBaseFail.code).toBe(1);
      expect(badBaseFail.error?.code).toBe('worktree_invalid_base');

      // 2. Managed worktree create + idempotent retry-operation + workspace inspector verification
      const createOp = randomUUID();
      const created = await runCliJson(
        [
          'worktree',
          'create',
          '--name',
          'feat-alpha',
          '--branch',
          'feat/alpha',
          '--repo',
          repoDir,
          '--retry-operation',
          createOp
        ],
        dataDir
      );
      expect(created.code, created.rawStderr).toBe(0);
      const wtPath = String(created.data.path);
      expect(wtPath.startsWith(realpathSync(path.join(dataDir, 'worktrees')))).toBe(true);
      expect(created.data.branch).toBe('feat/alpha');
      expect(created.data.isManaged).toBe(true);

      const replayCreate = await runCliJson(
        [
          'worktree',
          'create',
          '--name',
          'feat-alpha',
          '--branch',
          'feat/alpha',
          '--repo',
          repoDir,
          '--retry-operation',
          createOp
        ],
        dataDir
      );
      expect(replayCreate.code).toBe(0);
      expect(replayCreate.data.path).toBe(wtPath);

      const conflictOp = await runCliJson(
        [
          'worktree',
          'create',
          '--name',
          'other',
          '--branch',
          'feat/other',
          '--repo',
          repoDir,
          '--retry-operation',
          createOp
        ],
        dataDir
      );
      expect(conflictOp.code).toBe(1);
      expect(conflictOp.error?.code).toBe('operation_conflict');

      const branchConflict = await runCliJson(
        ['worktree', 'create', '--name', 'dup-alpha', '--branch', 'feat/alpha', '--repo', repoDir],
        dataDir
      );
      expect(branchConflict.code).toBe(1);
      expect(branchConflict.error?.code).toBe('worktree_branch_conflict');

      // managed-worktree-roots.json persisted cleanly with 0o600
      const managedFile = path.join(dataDir, 'managed-worktree-roots.json');
      expect(existsSync(managedFile)).toBe(true);
      expect(lstatSync(managedFile).mode & 0o777).toBe(0o600);

      // Bind a chat to managed worktree and verify workspace route recognizes git.isWorktree & repoRoot
      const wtChat = await workbench.modules.chat.service.create({
        roleId,
        title: 'Alpha Worktree Chat',
        directory: wtPath
      });
      const wsInspect = await workbench.app.inject({
        method: 'GET',
        url: `/api/chats/${encodeURIComponent(wtChat.chatId)}/workspace`
      });
      expect(wsInspect.statusCode).toBe(200);
      const wsData = (wsInspect.json() as {
        data: {
          status: string;
          projectContextAuthorized: boolean;
          git: { branch: string; isWorktree: boolean; repoRoot: string };
        };
      }).data;
      expect(wsData.status).toBe('ready');
      expect(wsData.projectContextAuthorized).toBe(true);
      expect(wsData.git.isWorktree).toBe(true);
      expect(wsData.git.branch).toBe('feat/alpha');
      expect(wsData.git.repoRoot).toBe(repoDir);

      // 3. Coordinator (agent_session depth=0) uses `worktree spawn --no-parent`
      const coordChat = await workbench.modules.chat.service.create({
        roleId,
        title: 'Coordinator Chat',
        directory: repoDir
      });
      const coordToken = workbench.cliAuth.mintAgentSessionToken({
        chatId: coordChat.chatId,
        roleId,
        workspaceDirectory: repoDir,
        orchestrationDepth: 0
      });
      const coordEnv: NodeJS.ProcessEnv = {
        ...process.env,
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: workbench.cliAuth.baseUrl,
        SIDERA_CALLER_TOKEN: coordToken,
        SIDERA_CHAT_ID: coordChat.chatId
      };

      const spawnPromptFile = path.join(temporaryDirectory('sidera-spawn-prompt-'), 'brief.md');
      writeFileSync(spawnPromptFile, 'Implement handoff module safely.', 'utf8');

      const spawnFailCountBefore = (await runCliJson(['worktree', 'list', '--repo', repoDir], dataDir)).data
        .worktrees as unknown[];

      const spawnFailBase = await runCliJson(
        [
          'worktree',
          'spawn',
          '--name',
          'should-not-exist',
          '--base',
          'refs/heads/missing',
          '--role',
          'WorktreeEngineer',
          '--prompt',
          'nope'
        ],
        dataDir,
        { env: coordEnv }
      );
      expect(spawnFailBase.code).toBe(1);
      expect(spawnFailBase.error?.code).toBe('worktree_invalid_base');
      const spawnFailCountAfter = (await runCliJson(['worktree', 'list', '--repo', repoDir], dataDir)).data
        .worktrees as unknown[];
      expect(spawnFailCountAfter.length).toBe(spawnFailCountBefore.length);

      const spawned = await runCliJson(
        [
          'worktree',
          'spawn',
          '--name',
          'handoff-branch',
          '--branch',
          'feat/handoff',
          '--role',
          'current',
          '--prompt-file',
          spawnPromptFile,
          '--no-parent'
        ],
        dataDir,
        { env: coordEnv }
      );
      expect(spawned.code, spawned.rawStderr).toBe(0);
      const spawnedChatId = String(spawned.data.chatId);
      const spawnedWtPath = String((spawned.data.worktree as { path: string }).path);
      expect(spawned.data.parentChatId).toBeNull();
      expect(spawned.data.orchestrationDepth).toBe(1);
      expect(spawned.data.focus).toBe(false);

      await waitForCondition(() =>
        fake.prompts.some((p) => p.input.includes('Implement handoff module safely.'))
      );
      const spawnInvocation = fake.prompts.find((p) =>
        p.input.includes('Implement handoff module safely.')
      )!;
      expect(spawnInvocation.env?.SIDERA_ORCHESTRATION_DEPTH).toBe('1');
      expect(spawnInvocation.env?.SIDERA_CHAT_ID).toBe(spawnedChatId);

      // Verify focus=false did NOT emit ui.open_chat(focus:true), while chats.changed fired.
      await new Promise((r) => setTimeout(r, 80));
      expect(
        sseEvents.some((e) => e.type === 'chats.changed' && e.chatId === spawnedChatId)
      ).toBe(true);
      expect(
        sseEvents.some((e) => e.type === 'ui.open_chat' && e.chatId === spawnedChatId && e.focus === true)
      ).toBe(false);

      // Verify anti-fission: spawned --no-parent child chat STILL gets depth=1 blocked cleanly!
      const spawnedChildEnv: NodeJS.ProcessEnv = {
        ...process.env,
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: workbench.cliAuth.baseUrl,
        SIDERA_CALLER_TOKEN: String(spawnInvocation.env!.SIDERA_CALLER_TOKEN),
        SIDERA_CHAT_ID: spawnedChatId
      };
      const nestedSpawn = await runCliJson(
        [
          'worktree',
          'spawn',
          '--name',
          'nested-forbidden',
          '--branch',
          'feat/nested-forbidden',
          '--role',
          'current',
          '--prompt',
          'must be blocked'
        ],
        dataDir,
        { env: spawnedChildEnv }
      );
      expect(nestedSpawn.code).toBe(1);
      expect(nestedSpawn.error?.code).toBe('cli_orchestration_depth_exceeded');
      const listAfterNested = (await runCliJson(['worktree', 'list', '--repo', repoDir], dataDir)).data
        .worktrees as Array<{ branch: string }>;
      expect(listAfterNested.some((w) => w.branch === 'feat/nested-forbidden')).toBe(false);

      // Verify worktree list scopes bound chats for agent_session (coord cannot see unrelated wtChat).
      const coordList = await runCliJson(['worktree', 'list'], dataDir, { env: coordEnv });
      expect(coordList.code).toBe(0);
      const alphaEntry = (
        coordList.data.worktrees as Array<{ branch: string | null; chats: Array<{ chatId: string }> }>
      ).find((w) => w.branch === 'feat/alpha');
      expect(alphaEntry?.chats.some((c) => c.chatId === wtChat.chatId)).toBe(false);

      // 4. `worktree rm` safety guards: main rejected, dirty rejected, busy chat rejected, --force --archive-chats cleans up!
      const rmMain = await runCliJson(['worktree', 'rm', repoDir, '--repo', repoDir, '--force'], dataDir);
      expect(rmMain.code).toBe(1);
      expect(rmMain.error?.code).toBe('worktree_cannot_remove_main');

      // Busy chat without --force -> 409 worktree_chat_busy
      const rmBusy = await runCliJson(
        ['worktree', 'rm', 'feat/handoff', '--repo', repoDir],
        dataDir
      );
      expect(rmBusy.code).toBe(1);
      expect(rmBusy.error?.code).toBe('worktree_chat_busy');

      // Finish held turn, make dirty file, confirm 409 worktree_dirty
      fake.resolveHeldSession(spawnInvocation.sessionId, 'completed');
      await runCliJson(['chat', 'wait', '--chat', spawnedChatId, '--timeout', '5'], dataDir);
      writeFileSync(path.join(spawnedWtPath, 'dirty.txt'), 'uncommitted change\n', 'utf8');
      const rmDirty = await runCliJson(
        ['worktree', 'rm', 'feat/handoff', '--repo', repoDir],
        dataDir
      );
      expect(rmDirty.code).toBe(1);
      expect(rmDirty.error?.code).toBe('worktree_dirty');

      // `--force --archive-chats` succeeds, deletes worktree, archives chat, revokes managed root
      const rmForce = await runCliJson(
        ['worktree', 'rm', 'feat/handoff', '--repo', repoDir, '--force', '--archive-chats'],
        dataDir
      );
      expect(rmForce.code, rmForce.rawStderr).toBe(0);
      expect(rmForce.data.removedPath).toBe(spawnedWtPath);
      expect(rmForce.data.archivedChatIds).toContain(spawnedChatId);
      expect(existsSync(spawnedWtPath)).toBe(false);
      const archivedChat = await workbench.modules.chat.service.read(spawnedChatId);
      expect(archivedChat.status).toBe('archived');
      const managedJsonAfter = JSON.parse(readFileSync(managedFile, 'utf8')) as { roots: string[] };
      expect(managedJsonAfter.roots).not.toContain(spawnedWtPath);
    } finally {
      abortCtrl.abort();
      await ssePump.catch(() => undefined);
    }
  });

  it('WorktreeManager enforces strictProjectRoots=true sandbox boundaries', async () => {
    const dataDir = temporaryDirectory('sidera-m2-sbx-data-');
    const sandboxParent = realpathSync(temporaryDirectory('sidera-m2-sbx-parent-'));
    const repoInside = initGitRepo(path.join(sandboxParent, 'app'));
    const equalRepo = initGitRepo(temporaryDirectory('sidera-m2-sbx-equal-'));
    const outsideDir = realpathSync(temporaryDirectory('sidera-m2-sbx-out-'));

    // App 1: sandbox is parent of repoInside -> auto-provisions under sandbox/.sidera-worktrees
    const fake = createControllableOarAdapter();
    const sbxApp = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      projectRoots: [sandboxParent],
      strictProjectRoots: true
    });
    openApps.push(sbxApp);
    await sbxApp.app.listen({ host: '127.0.0.1', port: 0 });

    const escapePath = await runCliJson(
      ['worktree', 'create', '--name', 'escape', '--path', path.join(outsideDir, 'escape'), '--repo', repoInside],
      dataDir
    );
    expect(escapePath.code).toBe(1);
    expect(escapePath.error?.code).toBe('project_not_authorized');

    const okInSandbox = await runCliJson(
      ['worktree', 'create', '--name', 'sbx-branch', '--repo', repoInside],
      dataDir
    );
    expect(okInSandbox.code, okInSandbox.rawStderr).toBe(0);
    const sbxPath = String(okInSandbox.data.path);
    expect(sbxPath.startsWith(path.join(sandboxParent, '.sidera-worktrees'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'managed-worktree-roots.json'))).toBe(false);

    // App 2: sandbox equals repoRoot -> rejects worktree_path_outside_sandbox when --path omitted
    const dataDir2 = temporaryDirectory('sidera-m2-sbx2-data-');
    const sbxEqualApp = await createSideraApp({
      dataDir: dataDir2,
      runtimeOarAdapter: fake.adapter,
      projectRoots: [equalRepo],
      strictProjectRoots: true
    });
    openApps.push(sbxEqualApp);
    await sbxEqualApp.app.listen({ host: '127.0.0.1', port: 0 });

    const eqFail = await runCliJson(
      ['worktree', 'create', '--name', 'cannot-escape', '--repo', equalRepo],
      dataDir2
    );
    expect(eqFail.code).toBe(1);
    expect(eqFail.error?.code).toBe('worktree_path_outside_sandbox');
  });

  it('DispatchCoordinator coalesces parallel done wakeups within quiet window, handles ask->reply roundtrip, escalates unexpected exits, enforces scope/plan gates, and recovers across restarts', async () => {
    const dataDir = temporaryDirectory('sidera-m2-dsp-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-dsp-repo-'));
    const outsideReport = path.join(temporaryDirectory('sidera-m2-outside-'), 'secret.txt');
    writeFileSync(outsideReport, 'outside report\n', 'utf8');

    const holdAllWorkers = new Set<string>();
    const failNextPrompt = new Set<string>();
    const fake = createControllableOarAdapter({
      onPrompt: async ({ env, input }) => {
        const chatId = env?.SIDERA_CHAT_ID ?? '';
        if (failNextPrompt.delete(chatId)) return 'fail';
        if (
          holdAllWorkers.has(chatId) ||
          env?.SIDERA_DISPATCH_ID ||
          input.includes('[SIDERA Supervised Subtask Dispatch]')
        ) {
          return 'hold';
        }
        return 'complete';
      }
    });

    let app1: SideraApp | undefined = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 120,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'unused',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(app1);
    await app1.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app1, 'codex', dataDir, 'Coordinator');
    const opencodeRole = await seedRole(app1, 'opencode', dataDir, 'SharedWorker');

    const coordChat = await app1.modules.chat.service.create({
      roleId,
      title: 'Main Coordinator',
      directory: repoDir
    });
    const planChat = await app1.modules.chat.service.create({
      roleId,
      title: 'Plan Readonly Chat',
      directory: repoDir,
      permissionMode: 'plan'
    });

    const coordToken = app1.cliAuth.mintAgentSessionToken({
      chatId: coordChat.chatId,
      roleId,
      workspaceDirectory: repoDir,
      orchestrationDepth: 0
    });
    const coordEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app1.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: coordToken,
      SIDERA_CHAT_ID: coordChat.chatId
    };
    const planEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app1.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: app1.cliAuth.mintAgentSessionToken({
        chatId: planChat.chatId,
        roleId,
        workspaceDirectory: repoDir,
        orchestrationDepth: 0
      }),
      SIDERA_CHAT_ID: planChat.chatId
    };

    // 1. Plan mode gate checks across worktree + dispatch
    expect((await runCliJson(['worktree', 'list'], dataDir, { env: planEnv })).code).toBe(0);
    expect((await runCliJson(['dispatch', 'list'], dataDir, { env: planEnv })).code).toBe(0);
    for (const deniedArgs of [
      ['worktree', 'create', '--name', 'p-wt'],
      ['worktree', 'spawn', '--name', 'p-sp', '--role', 'Coordinator', '--prompt', 'x'],
      ['worktree', 'rm', 'feat/x'],
      ['dispatch', 'start', '--title', 'p-dsp', '--spec', 'do work'],
      ['dispatch', 'done', '--summary', 'done'],
      ['dispatch', 'ask', '--question', 'why'],
      ['dispatch', 'reply', '--id', 'q_0000000000000000', '--body', 'yes'],
      ['dispatch', 'send', 'dsp_0000000000000000', '--body', 'hi'],
      ['dispatch', 'stop', 'dsp_0000000000000000']
    ]) {
      const res = await runCliJson(deniedArgs, dataDir, { env: planEnv });
      expect(res.code, `Expected plan-mode block for ${deniedArgs.join(' ')}`).toBe(1);
      expect(res.error?.code).toBe('cli_plan_mode_readonly');
    }

    // 2. Concurrent dual worker dispatch start -> Worker Preamble + SIDERA_DISPATCH_ID + coalesced <sidera_dispatch_wakeup>
    const specFile = path.join(temporaryDirectory('sidera-spec-'), 'spec.md');
    writeFileSync(specFile, 'Implement dual feature safely.', 'utf8');

    const [startA, startB] = await Promise.all([
      runCliJson(
        [
          'dispatch',
          'start',
          '--title',
          'Worker Alpha',
          '--worktree',
          'new',
          '--branch',
          'dispatch/alpha',
          '--spec',
          'Build Alpha module'
        ],
        dataDir,
        { env: coordEnv }
      ),
      runCliJson(
        [
          'dispatch',
          'start',
          '--title',
          'Worker Beta',
          '--worktree',
          'new',
          '--branch',
          'dispatch/beta',
          '--spec-file',
          specFile
        ],
        dataDir,
        { env: coordEnv }
      )
    ]);
    expect(startA.code, startA.rawStderr).toBe(0);
    expect(startB.code, startB.rawStderr).toBe(0);

    const dspA = String(startA.data.dispatchId);
    const workerChatA = String(startA.data.subtaskChatId);
    const worktreeA = String(startA.data.worktreePath);
    const dspB = String(startB.data.dispatchId);
    const workerChatB = String(startB.data.subtaskChatId);

    await waitForCondition(
      () =>
        fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === workerChatA) &&
        fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === workerChatB)
    );

    const promptA = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === workerChatA)!;
    const promptB = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === workerChatB)!;
    expect(promptA.env?.SIDERA_DISPATCH_ID).toBe(dspA);
    expect(promptA.env?.SIDERA_ORCHESTRATION_DEPTH).toBe('1');
    expect(promptA.input).toContain('[SIDERA Supervised Subtask Dispatch]');
    expect(promptA.input).toContain(`Dispatch ID: ${dspA}`);
    expect(promptA.input).toContain('Build Alpha module');
    expect(promptB.env?.SIDERA_DISPATCH_ID).toBe(dspB);
    expect(promptB.input).toContain('Implement dual feature safely.');

    const workerEnvA: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app1.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: String(promptA.env!.SIDERA_CALLER_TOKEN),
      SIDERA_CHAT_ID: workerChatA
    };
    const workerEnvB: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app1.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: String(promptB.env!.SIDERA_CALLER_TOKEN),
      SIDERA_CHAT_ID: workerChatB
    };

    // Status exposes caller.dispatchId & orchestrationDepth=1
    const statusA = await runCliJson(['status'], dataDir, { env: workerEnvA });
    expect(statusA.code).toBe(0);
    expect((statusA.data.caller as { dispatchId: string; orchestrationDepth: number }).dispatchId).toBe(dspA);
    expect((statusA.data.caller as { orchestrationDepth: number }).orchestrationDepth).toBe(1);

    // Cross-worker scope isolation & outside reportFile rejection
    const crossDone = await runCliJson(
      ['dispatch', 'done', '--dispatch', dspB, '--summary', 'hijack'],
      dataDir,
      { env: workerEnvA }
    );
    expect(crossDone.code).toBe(1);
    expect(crossDone.error?.code).toBe('cli_caller_scope_denied');

    const crossShow = await runCliJson(['dispatch', 'show', dspB], dataDir, { env: workerEnvA });
    expect(crossShow.code).toBe(1);
    expect(crossShow.error?.code).toBe('cli_caller_scope_denied');

    const escapeReport = await runCliJson(
      ['dispatch', 'done', '--summary', 'bad report', '--report-file', outsideReport],
      dataDir,
      { env: workerEnvA }
    );
    expect(escapeReport.code).toBe(1);
    expect(escapeReport.error?.code).toBe('cli_caller_scope_denied');

      const symlinkReport = path.join(worktreeA, 'escape-link.md');
    symlinkSync(outsideReport, symlinkReport);
    const symlinkDone = await runCliJson(
      ['dispatch', 'done', '--summary', 'symlink', '--report-file', 'escape-link.md'],
      dataDir,
      { env: workerEnvA, cwd: worktreeA }
    );
    expect(symlinkDone.code).toBe(1);
    expect(symlinkDone.error?.code).toBe('workspace_symlink_refused');
    rmSync(symlinkReport, { force: true });

    // Create valid report inside worktreeA; both Worker A & Worker B call `dispatch done` within 120ms quiet window!
    mkdirSync(path.join(worktreeA, 'reports'), { recursive: true });
    const validReportPath = path.join(worktreeA, 'reports', 'alpha.md');
    writeFileSync(validReportPath, '# Alpha Verification\nAll passed.\n', 'utf8');

    const doneA = await runCliJson(
      ['dispatch', 'done', '--summary', 'Alpha complete', '--report-file', 'reports/alpha.md'],
      dataDir,
      { env: workerEnvA, cwd: worktreeA }
    );
    expect(doneA.code, doneA.rawStderr).toBe(0);
    fake.resolveHeldSession(promptA.sessionId, 'completed');

    await new Promise((r) => setTimeout(r, 35));
    const doneB = await runCliJson(
      ['dispatch', 'done', '--summary', 'Beta complete'],
      dataDir,
      { env: workerEnvB }
    );
    expect(doneB.code, doneB.rawStderr).toBe(0);
    fake.resolveHeldSession(promptB.sessionId, 'completed');

    // Coordinator receives SINGLE coalesced wakeup containing BOTH Worker A & Worker B!
    await waitForCondition(() =>
      fake.prompts.some(
        (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes('<sidera_dispatch_wakeup')
      )
    );
    await new Promise((r) => setTimeout(r, 80));
    const coordWakeupsAfterBatch = fake.prompts.filter(
      (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes('<sidera_dispatch_wakeup')
    );
    expect(coordWakeupsAfterBatch).toHaveLength(1);
    const batchText = coordWakeupsAfterBatch[0]!.input;
    expect(batchText).toContain('event_count="2"');
    expect(batchText).toContain('still_running="0"');
    expect(batchText).toContain(`DONE · ${dspA}`);
    expect(batchText).toContain('Alpha complete');
    expect(batchText).toContain(`DONE · ${dspB}`);
    expect(batchText).toContain('Beta complete');
    expect(batchText).toContain(realpathSync(validReportPath));

    // 3. Zero-polling ask -> reply -> done roundtrip + worker cannot reply to own question
    const startC = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Worker Gamma',
        '--worktree',
        'new',
        '--branch',
        'dispatch/gamma',
        '--spec',
        'Ask coordinator before finishing'
      ],
      dataDir,
      { env: coordEnv }
    );
    expect(startC.code, startC.rawStderr).toBe(0);
    const dspC = String(startC.data.dispatchId);
    const workerChatC = String(startC.data.subtaskChatId);
    await waitForCondition(() => fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === workerChatC));
    const promptC1 = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === workerChatC)!;
    const workerEnvC: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app1.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: String(promptC1.env!.SIDERA_CALLER_TOKEN),
      SIDERA_CHAT_ID: workerChatC
    };

    const askRes = await runCliJson(
      ['dispatch', 'ask', '--question', 'Keep CSV header on empty export?'],
      dataDir,
      { env: workerEnvC }
    );
    expect(askRes.code, askRes.rawStderr).toBe(0);
    const qId = String(askRes.data.questionId);
    expect(qId.startsWith('q_')).toBe(true);

    // End Worker C's turn immediately after `ask` — status MUST remain waiting_answer (NEVER escalated!).
    fake.resolveHeldSession(promptC1.sessionId, 'completed');
    await waitForCondition(() =>
      fake.prompts.some(
        (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`questionId: ${qId}`)
      )
    );
    const showAsk = await runCliJson(['dispatch', 'show', dspC], dataDir, { env: coordEnv });
    expect(showAsk.data.status).toBe('waiting_answer');
    expect(showAsk.data.pendingQuestionId).toBe(qId);

    // Worker cannot reply to its own question; unknown question -> 404
    const selfReply = await runCliJson(
      ['dispatch', 'reply', '--id', qId, '--body', 'self answer'],
      dataDir,
      { env: workerEnvC }
    );
    expect(selfReply.code).toBe(1);
    expect(selfReply.error?.code).toBe('cli_caller_scope_denied');

    const missingReply = await runCliJson(
      ['dispatch', 'reply', '--id', 'q_missing0000000000', '--body', 'nope'],
      dataDir,
      { env: coordEnv }
    );
    expect(missingReply.code).toBe(1);
    expect(missingReply.error?.code).toBe('dispatch_question_not_found');

    // Coordinator replies with --retry-operation; replay is idempotent, second without opId hits 409 already answered
    const replyOp = randomUUID();
    const coordReply = await runCliJson(
      ['dispatch', 'reply', '--id', qId, '--body', 'Yes, preserve headers.', '--retry-operation', replyOp],
      dataDir,
      { env: coordEnv }
    );
    expect(coordReply.code, coordReply.rawStderr).toBe(0);

    const coordReplyReplay = await runCliJson(
      ['dispatch', 'reply', '--id', qId, '--body', 'Yes, preserve headers.', '--retry-operation', replyOp],
      dataDir,
      { env: coordEnv }
    );
    expect(coordReplyReplay.code).toBe(0);

    const dupReply = await runCliJson(
      ['dispatch', 'reply', '--id', qId, '--body', 'Again'],
      dataDir,
      { env: coordEnv }
    );
    expect(dupReply.code).toBe(1);
    expect(dupReply.error?.code).toBe('dispatch_question_already_answered');

    // Worker C receives reply in a new resumed turn and finishes with `dispatch done`
    await waitForCondition(
      () => fake.prompts.filter((p) => p.env?.SIDERA_CHAT_ID === workerChatC).length >= 2
    );
    const promptC2 = fake.prompts.filter((p) => p.env?.SIDERA_CHAT_ID === workerChatC)[1]!;
    expect(promptC2.input).toContain(`[Coordinator Reply to ${qId}]`);
    expect(promptC2.input).toContain('Yes, preserve headers.');

    const doneC = await runCliJson(['dispatch', 'done', '--summary', 'Preserved headers'], dataDir, {
      env: workerEnvC
    });
    expect(doneC.code).toBe(0);
    fake.resolveHeldSession(promptC2.sessionId, 'completed');
    await waitForCondition(() =>
      fake.prompts.some(
        (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`DONE · ${dspC}`)
      )
    );

    // 4. Escalation: worker exits silently without callback -> worker_exited_without_callback; failed turn -> worker_turn_failed
    const startSilent = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Silent Exit Worker',
        '--worktree',
        'new',
        '--branch',
        'dispatch/silent',
        '--spec',
        'Forget to call done'
      ],
      dataDir,
      { env: coordEnv }
    );
    const dspSilent = String(startSilent.data.dispatchId);
    const workerSilent = String(startSilent.data.subtaskChatId);
    await waitForCondition(() => fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === workerSilent));
    const promptSilent = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === workerSilent)!;
    fake.resolveHeldSession(promptSilent.sessionId, 'completed');

    await waitForCondition(() =>
      fake.prompts.some(
        (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`ESCALATED · ${dspSilent}`)
      )
    );
    const showSilent = await runCliJson(['dispatch', 'show', dspSilent], dataDir, { env: coordEnv });
    expect(showSilent.data.status).toBe('escalated');
    expect(showSilent.data.escalationReason).toBe('worker_exited_without_callback');

    const silentWakeup = fake.prompts
      .filter((p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId)
      .find((p) => p.input.includes(`ESCALATED · ${dspSilent}`))!;
    expect(silentWakeup.input).toContain('worker_exited_without_callback');

    // Coordinator resumes silent escalated worker via `dispatch send` -> fails cleanly -> escalates as worker_turn_failed
    failNextPrompt.add(workerSilent);
    const sendFollowup = await runCliJson(
      ['dispatch', 'send', dspSilent, '--body', 'Retry carefully'],
      dataDir,
      { env: coordEnv }
    );
    expect(sendFollowup.code, sendFollowup.rawStderr).toBe(0);
    await waitForCondition(() =>
      fake.prompts.some(
        (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes('worker_turn_failed')
      )
    );
    const showFailed = await runCliJson(['dispatch', 'show', dspSilent], dataDir, { env: coordEnv });
    expect(showFailed.data.status).toBe('escalated');
    expect(showFailed.data.escalationReason).toBe('worker_turn_failed');

    // `dispatch read` projects recent turns cleanly
    const readSilent = await runCliJson(['dispatch', 'read', dspSilent, '--turns', '5'], dataDir, {
      env: coordEnv
    });
    expect(readSilent.code, readSilent.rawStderr).toBe(0);
    expect((readSilent.data.turns as unknown[]).length).toBeGreaterThanOrEqual(2);

    // 5. `dispatch stop` halts active worker and produces zero self-escalation wakeup
    const startStopTarget = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Stopped Worker',
        '--worktree',
        'new',
        '--branch',
        'dispatch/stop-target',
        '--spec',
        'Hold forever until stopped'
      ],
      dataDir,
      { env: coordEnv }
    );
    const dspStop = String(startStopTarget.data.dispatchId);
    const workerStop = String(startStopTarget.data.subtaskChatId);
    await waitForCondition(() => fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === workerStop));

    const wakeupsBeforeStop = fake.prompts.filter(
      (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes('<sidera_dispatch_wakeup')
    ).length;
    const stopRes = await runCliJson(['dispatch', 'stop', dspStop], dataDir, { env: coordEnv });
    expect(stopRes.code, stopRes.rawStderr).toBe(0);
    await new Promise((r) => setTimeout(r, 250));
    const wakeupsAfterStop = fake.prompts.filter(
      (p) => p.env?.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes('<sidera_dispatch_wakeup')
    ).length;
    expect(wakeupsAfterStop).toBe(wakeupsBeforeStop);
    expect((await runCliJson(['dispatch', 'show', dspStop], dataDir, { env: coordEnv })).data.status).toBe('stopped');

    // 6. Mode B Shared Runtime (`opencode`) dispatch + Service Restart persistence check
    const startShared = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Mode B Persist Worker',
        '--worktree',
        'new',
        '--branch',
        'dispatch/shared-restart',
        '--role',
        opencodeRole.roleId,
        '--spec',
        'Verify Mode B shared lease and restart persistence'
      ],
      dataDir,
      { env: coordEnv }
    );
    expect(startShared.code, startShared.rawStderr).toBe(0);
    const dspShared = String(startShared.data.dispatchId);
    const workerShared = String(startShared.data.subtaskChatId);
    await waitForCondition(() =>
      fake.prompts.some((p) => p.input.includes(`Dispatch ID: ${dspShared}`))
    );
    const promptShared1 = fake.prompts.find((p) =>
      p.input.includes(`Dispatch ID: ${dspShared}`)
    )!;
    // Mode B invariant: shared daemon env omits SIDERA_CHAT_ID and uses SIDERA_SHARED_CALLER_DIR leases.
    expect(promptShared1.env?.SIDERA_CHAT_ID).toBeUndefined();
    const sharedDir1 = String(promptShared1.env!.SIDERA_SHARED_CALLER_DIR);
    await waitForCondition(() =>
      existsSync(path.join(sharedDir1, sharedLeaseFilename(promptShared1.sessionId)))
    );
    const leaseDoc1 = JSON.parse(
      readFileSync(path.join(sharedDir1, sharedLeaseFilename(promptShared1.sessionId)), 'utf8')
    ) as { chatId: string; dispatchId?: string; orchestrationDepth: number };
    expect(leaseDoc1.chatId).toBe(workerShared);
    expect(leaseDoc1.dispatchId).toBe(dspShared);
    expect(leaseDoc1.orchestrationDepth).toBe(1);

    // Complete Mode B worker via `dispatch done` under shared lease, then restart BEFORE quiet window!
    const doneShared = await runCliJson(
      ['dispatch', 'done', '--summary', 'Mode B completed before restart'],
      dataDir,
      {
        env: {
          PATH: process.env.PATH ?? '',
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_URL: app1.cliAuth.baseUrl,
          SIDERA_SHARED_CALLER_DIR: sharedDir1,
          OPENCODE_SESSION_ID: promptShared1.sessionId
        }
      }
    );
    expect(doneShared.code, doneShared.rawStderr).toBe(0);
    fake.resolveHeldSession(promptShared1.sessionId, 'completed');
    await runCliJson(['chat', 'wait', '--chat', workerShared, '--timeout', '5'], dataDir);
    await app1.close();
    openApps.pop();
    app1 = undefined;

    const app2 = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 120,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'unused',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(app2);
    await app2.app.listen({ host: '127.0.0.1', port: 0 });

    // Confirm persisted dispatches, pending_wakeup recovery, and orchestration metadata survive restart!
    expect(app2.cliAuth.getChatOrchestrationDepth(workerShared)).toBe(1);
    expect(app2.cliAuth.getChatDispatchId(workerShared)).toBe(dspShared);
    await waitForCondition(() =>
      fake.prompts.some(
        (p) =>
          p.env?.SIDERA_CHAT_ID === coordChat.chatId &&
          p.input.includes(`DONE · ${dspShared}`)
      )
    );

    const listedAfterRestart = await runCliJson(['dispatch', 'list', '--status', 'done'], dataDir);
    expect(listedAfterRestart.code, listedAfterRestart.rawStderr).toBe(0);
    const doneRows = listedAfterRestart.data as unknown as Array<{ dispatchId: string; status: string }>;
    expect(doneRows.some((d) => d.dispatchId === dspA && d.status === 'done')).toBe(true);
    expect(doneRows.every((d) => d.status === 'done')).toBe(true);

    // Worker cannot remove parent's or sibling's managed worktree
    const workerRmDeny = await runCliJson(
      ['worktree', 'rm', 'dispatch/alpha', '--repo', repoDir, '--force'],
      dataDir,
      {
        env: {
          ...process.env,
          SIDERA_AGENT_MANAGED: '1',
          SIDERA_URL: app2.cliAuth.baseUrl,
          SIDERA_CALLER_TOKEN: app2.cliAuth.mintAgentSessionToken({
            chatId: workerChatA,
            roleId,
            parentChatId: coordChat.chatId,
            workspaceDirectory: worktreeA,
            dispatchId: dspA,
            orchestrationDepth: 1
          }),
          SIDERA_CHAT_ID: workerChatA
        }
      }
    );
    expect(workerRmDeny.code).toBe(1);
    expect(workerRmDeny.error?.code).toBe('cli_caller_scope_denied');

    // dispatch start --worktree <existingAbsPath> runs inside pre-created authorized worktree
    const preCreatedRes = await runCliJson(
      ['worktree', 'create', '--name', 'pre-existing-wt', '--branch', 'feat/pre-existing', '--repo', repoDir],
      dataDir
    );
    expect(preCreatedRes.code, preCreatedRes.rawStderr).toBe(0);
    const preCreatedPath = String(preCreatedRes.data.path);
    const existingStart = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Existing WT Worker',
        '--worktree',
        preCreatedPath,
        '--parent',
        coordChat.chatId,
        '--spec',
        'Work inside existing worktree'
      ],
      dataDir
    );
    expect(existingStart.code, existingStart.rawStderr).toBe(0);
    expect(existingStart.data.worktreePath).toBe(preCreatedPath);
    expect(existingStart.data.branch).toBe('feat/pre-existing');

    const allRestartList = await runCliJson(['dispatch', 'list'], dataDir);
    expect(allRestartList.code, allRestartList.rawStderr).toBe(0);
    expect((allRestartList.data as unknown as Array<{ dispatchId: string }>).some((d) => d.dispatchId === dspShared)).toBe(true);

    // Trigger follow-up send after restart -> resumed worker STILL gets Mode B lease with dispatchId + depth=1!
    const coordEnv2: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app2.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: app2.cliAuth.mintAgentSessionToken({
        chatId: coordChat.chatId,
        roleId,
        workspaceDirectory: repoDir,
        orchestrationDepth: 0
      }),
      SIDERA_CHAT_ID: coordChat.chatId
    };
    const restartSend = await runCliJson(
      ['dispatch', 'send', dspShared, '--body', 'Confirm after daemon restart'],
      dataDir,
      { env: coordEnv2 }
    );
    expect(restartSend.code, restartSend.rawStderr).toBe(0);

    await waitForCondition(() =>
      fake.prompts.some((p) => p.input.includes('Confirm after daemon restart'))
    );
    const sharedDir2 = path.join(dataDir, 'caller-leases');
    await waitForCondition(() =>
      existsSync(path.join(sharedDir2, sharedLeaseFilename(promptShared1.sessionId)))
    );
    const leaseDoc2 = JSON.parse(
      readFileSync(path.join(sharedDir2, sharedLeaseFilename(promptShared1.sessionId)), 'utf8')
    ) as { dispatchId?: string; orchestrationDepth: number; token: string };
    expect(leaseDoc2.dispatchId).toBe(dspShared);
    expect(leaseDoc2.orchestrationDepth).toBe(1);

    // Calling status under Mode B shared lease resolves caller.dispatchId & depth=1
    const modeBStatus = await runCliJson(['status'], dataDir, {
      env: {
        PATH: process.env.PATH ?? '',
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_URL: app2.cliAuth.baseUrl,
        SIDERA_SHARED_CALLER_DIR: sharedDir2,
        OPENCODE_SESSION_ID: promptShared1.sessionId
      }
    });
    expect(modeBStatus.code, modeBStatus.rawStderr).toBe(0);
    expect((modeBStatus.data.caller as { dispatchId: string; orchestrationDepth: number }).dispatchId).toBe(dspShared);
    expect((modeBStatus.data.caller as { orchestrationDepth: number }).orchestrationDepth).toBe(1);
  });

  it('DispatchCoordinator enforces maxCoalesceWindowMs cap against continuous wakeup starvation', async () => {
    const dataDir = temporaryDirectory('sidera-m2-cap-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const submittedTexts: string[] = [];
    const parentId = randomUUID();
    const w1 = randomUUID();
    const w2 = randomUUID();
    const w3 = randomUUID();
    const fakeChat = {
      service: {
        read: async (id: string) => ({
          chatId: id,
          roleId: randomUUID(),
          title: 'Coord',
          status: 'active',
          queuePaused: false,
          settings: {},
          revision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        submit: async (_chatId: string, input: { readonly text: string }) => {
          submittedTexts.push(input.text);
          return { inputId: randomUUID(), status: 'accepted' };
        },
        subscribeRecords: () => () => undefined
      }
    } as never;

    let clockMs = 1_000_000;
    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: fakeChat,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 120,
      maxCoalesceWindowMs: 200,
      now: () => clockMs
    });

    try {
      const insertRow = (dispatchId: string, workerId: string) => {
        const ts = new Date(clockMs).toISOString();
        db.db
          .prepare(
            `INSERT INTO server_cli_dispatches (
              dispatch_id, parent_chat_id, worker_chat_id, title, spec,
              worktree_path, branch, managed_worktree, status,
              pending_wakeup, wakeup_seq, events_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', 0, 0, '[]', ?, ?)`
          )
          .run(dispatchId, parentId, workerId, dispatchId, 'spec', '/tmp/wt', dispatchId, ts, ts);
      };
      insertRow('dsp_cap_1', w1);
      insertRow('dsp_cap_2', w2);
      insertRow('dsp_cap_3', w3);

      // Reset quiet window every 80ms; maxCoalesceWindowMs=200 forces flush by ~200ms rather than 120*3!
      await coordinator.markDone({ callerMode: 'agent_session', callerChatId: w1, summary: 'one' });
      await new Promise((r) => setTimeout(r, 80));
      clockMs += 80;
      await coordinator.markDone({ callerMode: 'agent_session', callerChatId: w2, summary: 'two' });
      await new Promise((r) => setTimeout(r, 80));
      clockMs += 80;
      await coordinator.markDone({ callerMode: 'agent_session', callerChatId: w3, summary: 'three' });

      await waitForCondition(() => submittedTexts.length >= 1, 1_000, 15);
      expect(submittedTexts[0]).toContain('dsp_cap_1');
      expect(submittedTexts[0]).toContain('dsp_cap_2');
      expect(submittedTexts[0]).toContain('dsp_cap_3');
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('R2-01/R2-06: WorktreeManager allows uncanonicalized symlink-parent --path and rejects dangling & intermediate symlinks', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r2-sym-data-');
    // Preserve uncanonicalized os.tmpdir() parent (e.g. macOS /var -> /private/var)
    const rawSandboxParent = temporaryDirectory('sidera-m2-r2-sym-parent-');
    const canonicalSandboxParent = realpathSync(rawSandboxParent);
    const repoInside = initGitRepo(path.join(rawSandboxParent, 'repo-app'));

    const fake = createControllableOarAdapter();
    const sbxApp = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      projectRoots: [rawSandboxParent],
      strictProjectRoots: true
    });
    openApps.push(sbxApp);
    await sbxApp.app.listen({ host: '127.0.0.1', port: 0 });

    // Uncanonicalized explicit --path under symlinked OS parent (and nested non-existent parent) succeeds
    const uncanonicalExplicitWt = path.join(rawSandboxParent, 'nested-custom', 'wt-macos-alias');
    const createOk = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'wt-uncanonical-ok',
        '--path',
        uncanonicalExplicitWt,
        '--repo',
        path.join(rawSandboxParent, 'repo-app')
      ],
      dataDir
    );
    expect(createOk.code, createOk.rawStderr).toBe(0);
    expect(createOk.data.path).toBe(path.join(canonicalSandboxParent, 'nested-custom', 'wt-macos-alias'));
    expect(existsSync(String(createOk.data.path))).toBe(true);

    // Same when sandbox was pinned canonically while caller passes uncanonicalized --path (macOS /var vs /private/var)
    if (rawSandboxParent !== canonicalSandboxParent) {
      const dataDirCanonical = temporaryDirectory('sidera-m2-r2-canon-data-');
      const canonApp = await createSideraApp({
        dataDir: dataDirCanonical,
        runtimeOarAdapter: fake.adapter,
        projectRoots: [canonicalSandboxParent],
        strictProjectRoots: true
      });
      openApps.push(canonApp);
      await canonApp.app.listen({ host: '127.0.0.1', port: 0 });

      const uncanonicalAgainstCanon = path.join(rawSandboxParent, 'nested-canon', 'wt-via-os-alias');
      const canonOk = await runCliJson(
        [
          'worktree',
          'create',
          '--name',
          'wt-canon-ok',
          '--path',
          uncanonicalAgainstCanon,
          '--repo',
          repoInside
        ],
        dataDirCanonical
      );
      expect(canonOk.code, canonOk.rawStderr).toBe(0);
      expect(canonOk.data.path).toBe(path.join(canonicalSandboxParent, 'nested-canon', 'wt-via-os-alias'));
    }

    // Dangling symlink at leaf AND intermediate segment must fail closed with workspace_symlink_refused
    const danglingPath = path.join(rawSandboxParent, 'dangling-target');
    symlinkSync(path.join(rawSandboxParent, 'does-not-exist-target'), danglingPath);
    const danglingLeaf = await runCliJson(
      ['worktree', 'create', '--name', 'wt-dangle-leaf', '--path', danglingPath, '--repo', repoInside],
      dataDir
    );
    expect(danglingLeaf.code).toBe(1);
    expect(danglingLeaf.error?.code).toBe('workspace_symlink_refused');

    const danglingAncestor = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'wt-dangle-child',
        '--path',
        path.join(danglingPath, 'child-wt'),
        '--repo',
        repoInside
      ],
      dataDir
    );
    expect(danglingAncestor.code).toBe(1);
    expect(danglingAncestor.error?.code).toBe('workspace_symlink_refused');

    // Intermediate symlink pointing inside sandbox is also rejected
    const realSubdir = path.join(rawSandboxParent, 'real-sub');
    mkdirSync(realSubdir, { recursive: true });
    const symSubdir = path.join(rawSandboxParent, 'sym-sub');
    symlinkSync(realSubdir, symSubdir);
    const intermediateSym = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'wt-sym-sub',
        '--path',
        path.join(symSubdir, 'child-wt'),
        '--repo',
        repoInside
      ],
      dataDir
    );
    expect(intermediateSym.code).toBe(1);
    expect(intermediateSym.error?.code).toBe('workspace_symlink_refused');
  });

  it('R2-02: DispatchCoordinator enforces CAS on concurrent replyToQuestion and rolls back DB state on reply/send submit failure', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r2-cas-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const workerId = randomUUID();
    let failSubmit = false;
    let yieldReadOnce = false;
    let submitCount = 0;

    const fakeChat = {
      service: {
        read: async (id: string) => {
          if (yieldReadOnce) {
            await new Promise((r) => setTimeout(r, 25));
          }
          return {
            chatId: id,
            roleId: randomUUID(),
            title: 'Worker',
            status: 'active',
            queuePaused: false,
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          };
        },
        resumeQueue: async () => undefined,
        submit: async (_id: string, input: { readonly inputId: string }) => {
          if (failSubmit) {
            throw new Error('simulated_submit_failure');
          }
          submitCount += 1;
          return { inputId: input.inputId, status: 'accepted' };
        },
        subscribeRecords: () => () => undefined
      }
    } as never;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: fakeChat,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 50
    });

    try {
      const ts = new Date().toISOString();
      const initialInputId = randomUUID();
      db.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            active_input_id, pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', ?, 0, 0, '[]', ?, ?)`
        )
        .run('dsp_r2_cas', parentId, workerId, 'CAS Worker', 'spec', dataDir, 'b1', initialInputId, ts, ts);

      const asked = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: workerId,
        question: 'Choose strategy?'
      });
      const qId = asked.questionId;

      // 1) Roll back atomically if reply submit throws
      failSubmit = true;
      await expect(
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: qId,
          body: 'Use Option A'
        })
      ).rejects.toThrow('simulated_submit_failure');

      const afterFailedReply = coordinator.getDispatch('dsp_r2_cas')!;
      expect(afterFailedReply.status).toBe('waiting_answer');
      expect(afterFailedReply.pendingQuestionId).toBe(qId);
      expect(afterFailedReply.pendingQuestion).toBe('Choose strategy?');
      expect(afterFailedReply.activeInputId).toBe(initialInputId);
      expect(afterFailedReply.events).toHaveLength(1);
      expect(submitCount).toBe(0);

      // 2) Concurrent replyToQuestion CAS allows only one winner
      failSubmit = false;
      yieldReadOnce = true;
      const [r1, r2] = await Promise.allSettled([
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: qId,
          body: 'Winner'
        }),
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: qId,
          body: 'Loser'
        })
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0]!.reason as { code?: string }).code).toBe('dispatch_question_already_answered');
      expect(submitCount).toBe(1);

      // 3) Roll back atomically if sendToWorker submit throws
      yieldReadOnce = false;
      const beforeSend = coordinator.getDispatch('dsp_r2_cas')!;
      failSubmit = true;
      await expect(
        coordinator.sendToWorker({
          callerMode: 'local_owner',
          dispatchId: 'dsp_r2_cas',
          body: 'Follow-up must roll back'
        })
      ).rejects.toThrow('simulated_submit_failure');
      const afterFailedSend = coordinator.getDispatch('dsp_r2_cas')!;
      expect(afterFailedSend.status).toBe(beforeSend.status);
      expect(afterFailedSend.activeInputId).toBe(beforeSend.activeInputId);
      expect(afterFailedSend.events).toEqual(beforeSend.events);

      // 4) Racing replyToQuestion against stopDispatch rejects loser with 409 dispatch_stopped
      failSubmit = false;
      const askedForStop = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: workerId,
        question: 'Stop race?'
      });
      yieldReadOnce = true;
      const replyPromise = coordinator.replyToQuestion({
        callerMode: 'local_owner',
        questionId: askedForStop.questionId,
        body: 'Too late'
      });
      // Give read() a microtask to start before stopping dispatch synchronously in SQLite
      await new Promise((r) => setTimeout(r, 5));
      db.db
        .prepare("UPDATE server_cli_dispatches SET status = 'stopped', pending_question_id = NULL WHERE dispatch_id = ?")
        .run('dsp_r2_cas');
      await expect(replyPromise).rejects.toMatchObject({ code: 'dispatch_stopped' });
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('R2-03: #flushParentWakeups clears pending_wakeup on input_conflict replay and caps transient retry loops', async () => {
    const dataDir1 = temporaryDirectory('sidera-m2-r2-replay-data-');
    const db1 = openDatabase({
      dataDir: dataDir1,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const wReplay = randomUUID();
    let replaySubmitCalls = 0;

    const replayChat = {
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
        submit: async () => {
          replaySubmitCalls += 1;
          throw Object.assign(new Error('input id conflict'), { code: 'input_conflict' });
        },
        readInput: async (chatId: string, inputId: string) => ({
          inputId,
          chatId,
          status: 'accepted'
        }),
        subscribeRecords: () => () => undefined
      }
    } as never;

    const coordReplay = new DispatchCoordinator({
      db: db1.db,
      chat: replayChat,
      cliAuth: new CliAuthManager({ dataDir: dataDir1 }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 10,
      maxCoalesceWindowMs: 25
    });

    try {
      const ts = new Date().toISOString();
      db1.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', 0, 0, '[]', ?, ?)`
        )
        .run('dsp_replay', parentId, wReplay, 'Replay', 'spec', dataDir1, 'b1', ts, ts);

      await coordReplay.markDone({ callerMode: 'agent_session', callerChatId: wReplay, summary: 'done' });
      await waitForCondition(() => coordReplay.getDispatch('dsp_replay')?.pendingWakeup === false, 1_500, 15);
      await new Promise((r) => setTimeout(r, 120));
      expect(replaySubmitCalls).toBe(1);
    } finally {
      coordReplay.close();
      db1.close();
    }

    // Transient failure must stop after at most 3 backoff retries (1 initial + 3 retries = 4 calls)
    const dataDir2 = temporaryDirectory('sidera-m2-r2-retry-data-');
    const db2 = openDatabase({
      dataDir: dataDir2,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const wFail = randomUUID();
    let transientSubmitCalls = 0;

    const failingChat = {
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
        submit: async () => {
          transientSubmitCalls += 1;
          throw new Error('transient_wakeup_delivery_error');
        },
        readInput: async () => undefined,
        subscribeRecords: () => () => undefined
      }
    } as never;

    const coordRetry = new DispatchCoordinator({
      db: db2.db,
      chat: failingChat,
      cliAuth: new CliAuthManager({ dataDir: dataDir2 }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 10,
      maxCoalesceWindowMs: 25
    });

    try {
      const ts = new Date().toISOString();
      db2.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', 0, 0, '[]', ?, ?)`
        )
        .run('dsp_retry_cap', parentId, wFail, 'RetryCap', 'spec', dataDir2, 'b2', ts, ts);

      await coordRetry.markDone({ callerMode: 'agent_session', callerChatId: wFail, summary: 'done' });
      await waitForCondition(() => transientSubmitCalls === 4, 2_000, 15);
      await new Promise((r) => setTimeout(r, 150));
      expect(transientSubmitCalls).toBe(4);
      expect(coordRetry.getDispatch('dsp_retry_cap')?.pendingWakeup).toBe(true);
    } finally {
      coordRetry.close();
      db2.close();
    }
  });

  it('R2-04/R2-06: escalates queuePaused pending & unknown worker turns, rejects intermediate symlink reportFile, and blocks local_owner dispatch under parentChatId', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r2-pause-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const wPaused = randomUUID();
    const wUnknown = randomUUID();
    const queuedPendingId = randomUUID();
    const blockerFailedId = randomUUID();
    const unknownInputId = randomUUID();

    const pausedChatService = {
      read: async (id: string) => ({
        chatId: id,
        roleId: randomUUID(),
        title: 'Worker',
        status: 'active',
        queuePaused: id === wPaused,
        settings: {},
        revision: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }),
      inputs: async (id: string) =>
        id === wPaused
          ? [
              { inputId: blockerFailedId, status: 'failed' },
              { inputId: queuedPendingId, status: 'pending' }
            ]
          : [{ inputId: unknownInputId, status: 'unknown' }],
      submit: async () => ({ inputId: randomUUID(), status: 'accepted' }),
      subscribeRecords: () => () => undefined
    } as never;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: { service: pausedChatService } as never,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 25
    });

    try {
      const ts = new Date().toISOString();
      const insertStmt = db.db.prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          active_input_id, pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', ?, 0, 0, '[]', ?, ?)`
      );
      insertStmt.run('dsp_paused', parentId, wPaused, 'Paused', 'spec', dataDir, 'b1', queuedPendingId, ts, ts);
      insertStmt.run('dsp_unknown', parentId, wUnknown, 'Unknown', 'spec', dataDir, 'b2', unknownInputId, ts, ts);

      coordinator.start();

      await waitForCondition(
        () =>
          coordinator.getDispatch('dsp_paused')?.status === 'escalated' &&
          coordinator.getDispatch('dsp_unknown')?.status === 'escalated',
        2_000,
        15
      );
      expect(coordinator.getDispatch('dsp_paused')?.escalationReason).toBe('worker_turn_failed');
      expect(coordinator.getDispatch('dsp_unknown')?.escalationReason).toBe('worker_turn_failed');
    } finally {
      coordinator.close();
      db.close();
    }

    // Also test local_owner --parent child chat (with parentChatId set but no depth table entry)
    // and intermediate symlink inside worktree for `dispatch done --report-file`
    const e2eDataDir = temporaryDirectory('sidera-m2-r2-e2e-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-r2-e2e-repo-'));
    const fake = createControllableOarAdapter({ onPrompt: async () => 'hold' });
    const app = await createSideraApp({
      dataDir: e2eDataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 50
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app, 'codex', e2eDataDir, 'R2-Depth-Role');
    const rootChat = await app.modules.chat.service.create({
      roleId,
      title: 'Root Chat',
      workspaceDirectory: repoDir
    });
    const childViaApi = await app.modules.chat.service.create({
      roleId,
      title: 'Child Chat Direct API',
      workspaceDirectory: repoDir,
      parentChatId: rootChat.chatId
    });
    expect(app.cliAuth.getChatOrchestrationDepth(childViaApi.chatId)).toBe(0);

    const localOwnerNested = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Blocked Nested Owner Dispatch',
        '--worktree',
        'new',
        '--repo',
        repoDir,
        '--branch',
        'dispatch/r2-depth-block',
        '--parent',
        childViaApi.chatId,
        '--spec',
        'Must reject depth >= 1 parentChatId'
      ],
      e2eDataDir,
      { cwd: repoDir }
    );
    expect(localOwnerNested.code).toBe(1);
    expect(localOwnerNested.error?.code).toBe('cli_orchestration_depth_exceeded');

    // Intermediate symlink inside worktree must be rejected by resolveSafeReportFile
    const okStart = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Report Symlink Check',
        '--worktree',
        'new',
        '--repo',
        repoDir,
        '--branch',
        'dispatch/r2-report-sym',
        '--parent',
        rootChat.chatId,
        '--spec',
        'Check intermediate report symlink'
      ],
      e2eDataDir,
      { cwd: repoDir }
    );
    expect(okStart.code, okStart.rawStderr).toBe(0);
    const workerId = String(okStart.data.subtaskChatId);
    const wtPath = String(okStart.data.worktreePath);
    const realReportDir = path.join(wtPath, 'real-reports');
    const symReportDir = path.join(wtPath, 'sym-reports');
    mkdirSync(realReportDir, { recursive: true });
    writeFileSync(path.join(realReportDir, 'out.md'), '# hello\n', 'utf8');
    symlinkSync(realReportDir, symReportDir);

    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: app.cliAuth.mintAgentSessionToken({
        chatId: workerId,
        roleId,
        parentChatId: rootChat.chatId,
        workspaceDirectory: wtPath,
        dispatchId: String(okStart.data.dispatchId),
        orchestrationDepth: 1
      }),
      SIDERA_CHAT_ID: workerId
    };
    const badReport = await runCliJson(
      ['dispatch', 'done', '--summary', 'try sym dir', '--report-file', 'sym-reports/out.md'],
      e2eDataDir,
      { env: workerEnv, cwd: wtPath }
    );
    expect(badReport.code).toBe(1);
    expect(badReport.error?.code).toBe('workspace_symlink_refused');
  });

  it('R2-05: worktree rm --force --archive-chats waits for async stop settle before deleting worktree, avoids escalated wakeup, and retries archive conflicts', async () => {
    // 1) Unit verification of ordering (onBeforeForceStopChat -> stop -> wait for clear -> git rm -> archive retry)
    const unitDataDir = temporaryDirectory('sidera-m2-r2-rm-unit-data-');
    const unitRepo = initGitRepo(realpathSync(temporaryDirectory('sidera-m2-r2-rm-unit-repo-')));
    const registry = new WorkspaceRootRegistry({
      dataDir: unitDataDir,
      projectRoots: [unitRepo]
    });

    const timeline: string[] = [];
    const parentId = randomUUID();
    const busyChatId = randomUUID();
    const activeInputId = randomUUID();
    const activeExecId = randomUUID();
    const listeners = new Set<() => void>();

    let chatCurrentInputId: string | undefined = activeInputId;
    let chatCurrentExecId: string | undefined = activeExecId;
    let chatStatus: 'active' | 'archived' = 'active';
    let chatRevision = 2;
    let archiveAttempts = 0;
    let createdWtPath = '';

    const fakeChatModule = {
      service: {
        list: async () => [
          {
            chatId: busyChatId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Busy Worker',
            directory: createdWtPath,
            status: chatStatus,
            queuePaused: false,
            currentInputId: chatCurrentInputId,
            currentExecutionId: chatCurrentExecId,
            settings: {},
            revision: chatRevision,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        read: async () => ({
          chatId: busyChatId,
          parentChatId: parentId,
          roleId: randomUUID(),
          title: 'Busy Worker',
          directory: createdWtPath,
          status: chatStatus,
          queuePaused: false,
          currentInputId: chatCurrentInputId,
          currentExecutionId: chatCurrentExecId,
          settings: {},
          revision: chatRevision,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        inputs: async () => [
          {
            inputId: activeInputId,
            status: chatCurrentInputId === undefined ? 'interrupted' : 'running'
          }
        ],
        stop: async () => {
          timeline.push('stop_called');
          setTimeout(() => {
            timeline.push(existsSync(createdWtPath) ? 'wt_intact_before_settle' : 'wt_deleted_too_early');
            chatCurrentInputId = undefined;
            chatCurrentExecId = undefined;
            chatRevision += 1;
            for (const listener of listeners) listener();
          }, 60);
          return { operationId: randomUUID(), chatId: busyChatId, status: 'stopped', reasonCode: 'stop_requested' };
        },
        archive: async (_chatId: string, req: { readonly expectedRevision: number }) => {
          archiveAttempts += 1;
          expect(req.expectedRevision).toBe(chatRevision);
          if (archiveAttempts === 1) {
            throw Object.assign(new Error('stale revision'), { code: 'revision_conflict' });
          }
          chatRevision += 1;
          chatStatus = 'archived';
          return {
            chatId: busyChatId,
            status: chatStatus,
            revision: chatRevision
          };
        },
        subscribeRecords: (_chatId: string, listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }
      }
    } as never;

    const mgr = new WorktreeManager({
      dataDir: unitDataDir,
      workspaceRoots: registry,
      chat: fakeChatModule
    });
    const wtCreated = await mgr.createWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      name: 'unit-rm-busy',
      branch: 'feat/unit-rm-busy',
      repo: unitRepo
    });
    createdWtPath = wtCreated.path;

    const unitRmResult = await mgr.removeWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      target: 'feat/unit-rm-busy',
      repo: unitRepo,
      force: true,
      archiveChats: true,
      onBeforeForceStopChat: () => {
        timeline.push('before_force_stop');
      }
    });

    expect(timeline).toEqual(['before_force_stop', 'stop_called', 'wt_intact_before_settle']);
    expect(archiveAttempts).toBe(2);
    expect(unitRmResult.forced).toBe(true);
    expect(unitRmResult.archivedChatIds).toEqual([busyChatId]);
    expect(existsSync(createdWtPath)).toBe(false);

    // 2) E2E createSideraApp verification: busy + dirty dispatch worktree removed cleanly with archived chat & stopped dispatch
    const e2eDataDir = temporaryDirectory('sidera-m2-r2-rm-e2e-data-');
    const e2eRepo = initGitRepo(temporaryDirectory('sidera-m2-r2-rm-e2e-repo-'));
    const fake = createControllableOarAdapter({
      onPrompt: async () => 'hold',
      onAbort: ({ interruptTurn }) => {
        setTimeout(() => {
          interruptTurn();
        }, 40);
      }
    });
    const app = await createSideraApp({
      dataDir: e2eDataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 80
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app, 'codex', e2eDataDir, 'R2-Busy-Rm-Role');
    const coordChat = await app.modules.chat.service.create({
      roleId,
      title: 'Coord Busy Rm',
      workspaceDirectory: e2eRepo
    });
    const startBusy = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Busy Dirty Worker',
        '--worktree',
        'new',
        '--repo',
        e2eRepo,
        '--branch',
        'dispatch/r2-busy-rm',
        '--parent',
        coordChat.chatId,
        '--spec',
        'Stay held until worktree rm --force'
      ],
      e2eDataDir,
      { cwd: e2eRepo }
    );
    expect(startBusy.code, startBusy.rawStderr).toBe(0);
    const dspBusyId = String(startBusy.data.dispatchId);
    const busyWorkerChatId = String(startBusy.data.subtaskChatId);
    const busyWtPath = String(startBusy.data.worktreePath);

    await waitForCondition(async () => {
      const s = await app.modules.chat.service.read(busyWorkerChatId);
      return s.currentInputId !== undefined;
    });
    writeFileSync(path.join(busyWtPath, 'dirty.txt'), 'uncommitted change\n', 'utf8');

    const coordPromptsBefore = fake.prompts.filter((p) => p.input.includes('<sidera_dispatch_wakeup')).length;
    const rmE2e = await runCliJson(
      ['worktree', 'rm', 'dispatch/r2-busy-rm', '--repo', e2eRepo, '--force', '--archive-chats'],
      e2eDataDir
    );
    expect(rmE2e.code, rmE2e.rawStderr).toBe(0);
    expect(rmE2e.data.forced).toBe(true);
    expect(rmE2e.data.archivedChatIds).toEqual([busyWorkerChatId]);
    expect(existsSync(busyWtPath)).toBe(false);
    expect((await app.modules.chat.service.read(busyWorkerChatId)).status).toBe('archived');

    const shownAfterRm = await runCliJson(['dispatch', 'show', dspBusyId], e2eDataDir);
    expect(shownAfterRm.code, shownAfterRm.rawStderr).toBe(0);
    expect(shownAfterRm.data.status).toBe('stopped');

    await new Promise((r) => setTimeout(r, 180));
    const coordPromptsAfter = fake.prompts.filter((p) => p.input.includes('<sidera_dispatch_wakeup')).length;
    expect(coordPromptsAfter).toBe(coordPromptsBefore);
  });

  it('R3-01: worktree rm --force refuses destructive removal on stop timeout, restores dispatch/auth, completes after settle, and rejects incomplete archives', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r3-stop-to-data-');
    const repoDir = initGitRepo(realpathSync(temporaryDirectory('sidera-m2-r3-stop-to-repo-')));
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [repoDir]
    });

    const parentId = randomUUID();
    const busyChatId = randomUUID();
    const activeInputId = randomUUID();
    const activeExecId = randomUUID();
    let keepBusy = true;
    let forceArchiveBusy = false;
    let activeWtPath = '';

    const fakeChatModule = {
      service: {
        list: async () => [
          {
            chatId: busyChatId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Long Stop Worker',
            directory: activeWtPath,
            status: 'active',
            queuePaused: false,
            ...(keepBusy
              ? { currentInputId: activeInputId, currentExecutionId: activeExecId }
              : {}),
            settings: {},
            revision: 2,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        read: async () => ({
          chatId: busyChatId,
          parentChatId: parentId,
          roleId: randomUUID(),
          title: 'Long Stop Worker',
          directory: activeWtPath,
          status: 'active',
          queuePaused: false,
          ...(keepBusy
            ? { currentInputId: activeInputId, currentExecutionId: activeExecId }
            : {}),
          settings: {},
          revision: 2,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        inputs: async () => [
          {
            inputId: activeInputId,
            chatId: busyChatId,
            status: keepBusy ? 'running' : 'interrupted',
            queueOrder: 1
          }
        ],
        stop: async () => ({
          operationId: randomUUID(),
          chatId: busyChatId,
          status: 'accepted',
          reasonCode: 'stop_requested'
        }),
        archive: async () => {
          if (forceArchiveBusy) {
            throw new ChatModuleError('chat_busy', 'Compaction still active', 'chat_busy');
          }
          return {
            chatId: busyChatId,
            status: 'archived',
            revision: 3
          };
        },
        subscribeRecords: () => () => undefined
      }
    } as never;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: fakeChatModule,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 50
    });
    const mgr = new WorktreeManager({
      dataDir,
      workspaceRoots: registry,
      chat: fakeChatModule
    });
    const wtCreated = await mgr.createWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      name: 'r3-long-stop',
      branch: 'feat/r3-long-stop',
      repo: repoDir
    });
    activeWtPath = wtCreated.path;

    const ts = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec, repo_root,
          worktree_path, branch, managed_worktree, status, active_input_id,
          pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'running', ?, 0, 0, '[]', ?, ?)`
      )
      .run(
        'dsp_r3_longstop',
        parentId,
        busyChatId,
        'Long Stop',
        'spec',
        repoDir,
        wtCreated.path,
        'feat/r3-long-stop',
        activeInputId,
        ts,
        ts
      );
    coordinator.start();

    try {
      // 1) Runtime still holds dual IDs beyond 5s timeout -> 409 worktree_chat_stop_timeout;
      //    worktree directory, git registration, dynamic auth, and running dispatch are ALL preserved!
      await expect(
        mgr.removeWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          target: 'feat/r3-long-stop',
          repo: repoDir,
          force: true,
          archiveChats: true,
          onBeforeForceStopChat: (chatId) => coordinator.forceStopDispatchForChat(chatId)
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_chat_stop_timeout' });

      expect(existsSync(wtCreated.path)).toBe(true);
      const listAfterTimeout = await mgr.listWorktrees({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        repo: repoDir
      });
      expect(listAfterTimeout.worktrees.some((w) => w.path === wtCreated.path)).toBe(true);
      expect(registry.isManagedWorktree(wtCreated.path)).toBe(true);
      expect(coordinator.getDispatch('dsp_r3_longstop')?.status).toBe('running');

      // 2) Once runtime finishes settling, retry succeeds and archives cleanly
      keepBusy = false;
      const retryOk = await mgr.removeWorktree({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        target: 'feat/r3-long-stop',
        repo: repoDir,
        force: true,
        archiveChats: true,
        onBeforeForceStopChat: (chatId) => coordinator.forceStopDispatchForChat(chatId)
      });
      expect(retryOk.forced).toBe(true);
      expect(retryOk.archivedChatIds).toEqual([busyChatId]);
      expect(existsSync(wtCreated.path)).toBe(false);
      expect(coordinator.getDispatch('dsp_r3_longstop')?.status).toBe('stopped');

      // 3) Persistent archive busy after removal must fail loudly with 409 worktree_archive_incomplete
      keepBusy = false;
      forceArchiveBusy = true;
      const wtArchiveFail = await mgr.createWorktree({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        name: 'r3-archive-fail',
        branch: 'feat/r3-archive-fail',
        repo: repoDir
      });
      activeWtPath = wtArchiveFail.path;
      await expect(
        mgr.removeWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          target: 'feat/r3-archive-fail',
          repo: repoDir,
          force: true,
          archiveChats: true
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_archive_incomplete' });
    } finally {
      coordinator.close();
      db.close();
    }
  }, 20_000);

  it('R3-02: DispatchCoordinator serializes per-dispatch concurrency, preserves watchers cleanly, and surfaces 409 dispatch_interrupt_failed without idempotency poison', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r3-lock-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const workerId = randomUUID();
    let failResumeCallsRemaining = 0;
    const submittedInputs: Array<{ inputId: string; text: string }> = [];
    const listenerSet = new Set<() => void>();

    const fakeChat = {
      service: {
        read: async (id: string) => ({
          chatId: id,
          roleId: randomUUID(),
          title: 'Worker',
          status: 'active',
          queuePaused: true,
          settings: {},
          revision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        resumeQueue: async () => {
          await new Promise((r) => setTimeout(r, 15));
          if (failResumeCallsRemaining > 0) {
            failResumeCallsRemaining -= 1;
            throw new ChatModuleError('chat_busy', 'pause lock active', 'chat_busy');
          }
        },
        submit: async (_id: string, input: { readonly inputId: string; readonly text: string }) => {
          submittedInputs.push(input);
          return { inputId: input.inputId, status: 'accepted' };
        },
        subscribeRecords: (_chatId: string, listener: () => void) => {
          listenerSet.add(listener);
          return () => listenerSet.delete(listener);
        }
      }
    } as never;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: fakeChat,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 50
    });

    try {
      const ts = new Date().toISOString();
      db.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'running', 0, 0, '[]', ?, ?)`
        )
        .run('dsp_r3_conc', parentId, workerId, 'Conc', 'spec', dataDir, 'b1', ts, ts);

      const asked1 = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: workerId,
        question: 'Conc Question?'
      });

      // Group A: concurrent replyToQuestion (resumeQueue fails) + sendToWorker (succeeds)
      // Must serialize cleanly: 1 input submitted, watcher active, send wins!
      failResumeCallsRemaining = 1;
      const [resReplyA, resSendA] = await Promise.allSettled([
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: asked1.questionId,
          body: 'Failed reply'
        }),
        coordinator.sendToWorker({
          callerMode: 'local_owner',
          dispatchId: 'dsp_r3_conc',
          body: 'Successful follow-up'
        })
      ]);
      expect(resReplyA.status).toBe('rejected');
      expect(resSendA.status).toBe('fulfilled');
      expect(submittedInputs).toHaveLength(1);
      expect(submittedInputs[0]!.text).toBe('Successful follow-up');
      expect(listenerSet.size).toBe(1);
      expect(coordinator.getDispatch('dsp_r3_conc')?.status).toBe('running');
      expect(coordinator.getDispatch('dsp_r3_conc')?.activeInputId).toBe(submittedInputs[0]!.inputId);

      // Group B: back on waiting_answer, BOTH concurrent replyToQuestion and sendToWorker fail resumeQueue
      const asked2 = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: workerId,
        question: 'Preserved Question?'
      });
      expect(listenerSet.size).toBe(0);
      failResumeCallsRemaining = 2;
      const [resReplyB, resSendB] = await Promise.allSettled([
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: asked2.questionId,
          body: 'Fail both 1'
        }),
        coordinator.sendToWorker({
          callerMode: 'local_owner',
          dispatchId: 'dsp_r3_conc',
          body: 'Fail both 2'
        })
      ]);
      expect(resReplyB.status).toBe('rejected');
      expect(resSendB.status).toBe('rejected');
      expect(submittedInputs).toHaveLength(1);
      const afterBothFail = coordinator.getDispatch('dsp_r3_conc')!;
      expect(afterBothFail.status).toBe('waiting_answer');
      expect(afterBothFail.pendingQuestionId).toBe(asked2.questionId);
      expect(afterBothFail.pendingQuestion).toBe('Preserved Question?');
      expect(listenerSet.size).toBe(0);
    } finally {
      coordinator.close();
      db.close();
    }

    // Subtest ②: `send --interrupt` hitting operation_conflict via HTTP / CLI fails 409 without caching idempotent 200
    const appDataDir = temporaryDirectory('sidera-m2-r3-intr-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-r3-intr-repo-'));
    const fake = createControllableOarAdapter({ onPrompt: async () => 'hold' });
    const app = await createSideraApp({
      dataDir: appDataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app, 'codex', appDataDir, 'R3-Intr-Role');
    const coord = await app.modules.chat.service.create({
      roleId,
      title: 'Coord Intr',
      workspaceDirectory: repoDir
    });
    const started = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Interrupt Fail',
        '--worktree',
        'new',
        '--repo',
        repoDir,
        '--branch',
        'dispatch/r3-intr-fail',
        '--parent',
        coord.chatId,
        '--spec',
        'Hold turn'
      ],
      appDataDir,
      { cwd: repoDir }
    );
    expect(started.code, started.rawStderr).toBe(0);
    const dspId = String(started.data.dispatchId);
    const workerChatId = String(started.data.subtaskChatId);
    await waitForCondition(async () => (await app.modules.chat.service.read(workerChatId)).currentInputId !== undefined);

    const origInterrupt = app.modules.chat.service.interruptAndSend.bind(app.modules.chat.service);
    app.modules.chat.service.interruptAndSend = async () => {
      throw new ChatModuleError('operation_conflict', 'Concurrent priority stop won', 'operation_conflict');
    };

    const opId = randomUUID();
    try {
      const firstAttempt = await runCliJson(
        ['dispatch', 'send', dspId, '--body', 'Queued urgent note', '--interrupt', '--retry-operation', opId],
        appDataDir
      );
      expect(firstAttempt.code).toBe(1);
      expect(firstAttempt.error?.code).toBe('dispatch_interrupt_failed');

      // Retrying with same operationId must NOT return cached 200 OK
      const retryAttempt = await runCliJson(
        ['dispatch', 'send', dspId, '--body', 'Queued urgent note', '--interrupt', '--retry-operation', opId],
        appDataDir
      );
      expect(retryAttempt.code).toBe(1);

      const dspAfter = (await runCliJson(['dispatch', 'show', dspId], appDataDir)).data;
      expect(dspAfter.status).toBe('running');
      const workerInputs = await app.modules.chat.service.inputs(workerChatId, { limit: 10 });
      expect(workerInputs.some((i) => i.text === 'Queued urgent note')).toBe(true);
    } finally {
      app.modules.chat.service.interruptAndSend = origInterrupt;
    }
  });

  it('R3-03: #flushParentWakeups replays frozen batch idempotently across restart, separates new wakeup B@1, and refuses false clears', async () => {
    // 1) End-to-end frozen A@1 + new B@1 across app restart with real @sidera/chat
    const dataDir = temporaryDirectory('sidera-m2-r3-batch-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-r3-batch-repo-'));
    const fake = createControllableOarAdapter();
    let app1: SideraApp | undefined = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 40
    });
    openApps.push(app1);
    await app1.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app1, 'codex', dataDir, 'R3-Batch-Role');
    const coord = await app1.modules.chat.service.create({
      roleId,
      title: 'Coord Batch',
      workspaceDirectory: repoDir
    });
    const workerA = await app1.modules.chat.service.create({
      roleId,
      title: 'Worker A',
      workspaceDirectory: repoDir,
      parentChatId: coord.chatId
    });
    const workerB = await app1.modules.chat.service.create({
      roleId,
      title: 'Worker B',
      workspaceDirectory: repoDir,
      parentChatId: coord.chatId
    });

    // Pre-commit A@1 into parent chat BEFORE crash & close app1
    const frozenAInputId = randomUUID();
    await app1.modules.chat.service.submit(coord.chatId, {
      inputId: frozenAInputId,
      kind: 'message',
      text: `<sidera_dispatch_wakeup parent_chat_id="${coord.chatId}" event_count="1" still_running="1">\n[1] DONE · dsp_r3_a — Worker A\n</sidera_dispatch_wakeup>`
    });
    await runCliJson(['chat', 'wait', '--chat', coord.chatId, '--timeout', '5'], dataDir);
    await app1.close();
    openApps.pop();
    app1 = undefined;

    // Seed frozen A@1 (wakeup_input_id = frozenAInputId) and new un-frozen B@1 into SQLite while down
    const rawDb = openDatabase({ dataDir, migrations: [] });
    const ts = new Date().toISOString();
    const ins = rawDb.db.prepare(
      `INSERT INTO server_cli_dispatches (
        dispatch_id, parent_chat_id, worker_chat_id, title, spec,
        worktree_path, branch, managed_worktree, status, summary,
        pending_wakeup, last_event_kind, wakeup_seq, wakeup_input_id, wakeup_batch_seq,
        events_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'spec', ?, ?, 1, 'done', ?, 1, 'done', 1, ?, ?, '[]', ?, ?)`
    );
    ins.run('dsp_r3_a', coord.chatId, workerA.chatId, 'Worker A', repoDir, 'ba', 'A ok', frozenAInputId, 1, ts, ts);
    ins.run('dsp_r3_b', coord.chatId, workerB.chatId, 'Worker B', repoDir, 'bb', 'B ok', null, null, ts, ts);
    rawDb.close();

    const app2 = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 40
    });
    openApps.push(app2);
    await app2.app.listen({ host: '127.0.0.1', port: 0 });

    await waitForCondition(() => {
      const rows = app2.database.db
        .prepare(
          "SELECT dispatch_id, pending_wakeup, wakeup_input_id, wakeup_batch_seq FROM server_cli_dispatches WHERE dispatch_id IN ('dsp_r3_a', 'dsp_r3_b')"
        )
        .all() as Array<{
        readonly dispatch_id: string;
        readonly pending_wakeup: number;
        readonly wakeup_input_id: string | null;
        readonly wakeup_batch_seq: number | null;
      }>;
      return (
        rows.length === 2 &&
        rows.every(
          (r) => r.pending_wakeup === 0 && r.wakeup_input_id === null && r.wakeup_batch_seq === null
        )
      );
    }, 3_000, 20);

    const parentInputs = await app2.modules.chat.service.inputs(coord.chatId, { limit: 20 });
    const occurrencesOfA = parentInputs.filter((i) => i.text.includes('dsp_r3_a'));
    const occurrencesOfB = parentInputs.filter((i) => i.text.includes('dsp_r3_b'));
    expect(occurrencesOfA).toHaveLength(1);
    expect(occurrencesOfA[0]!.inputId).toBe(frozenAInputId);
    expect(occurrencesOfB).toHaveLength(1);
    expect(occurrencesOfB[0]!.text).not.toContain('dsp_r3_a');

    // 2) Fault injection: transient read failure + other-chat input_conflict never drop pending_wakeup,
    //    whereas explicit ChatModuleError('chat_not_found') clears cleanly.
    const unitDataDir = temporaryDirectory('sidera-m2-r3-err-data-');
    const unitDb = openDatabase({
      dataDir: unitDataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const pId = randomUUID();
    const otherChatId = randomUUID();
    const wId = randomUUID();
    let mode: 'transient_read' | 'other_chat_conflict' | 'chat_not_found' = 'transient_read';

    const coordUnit = new DispatchCoordinator({
      db: unitDb.db,
      chat: {
        service: {
          read: async (id: string) => {
            if (mode === 'transient_read') {
              throw new Error('transient_sqlite_busy');
            }
            if (mode === 'chat_not_found') {
              throw new ChatModuleError('chat_not_found', 'deleted', 'chat_not_found');
            }
            return {
              chatId: id,
              roleId: randomUUID(),
              title: 'Parent',
              status: 'active',
              queuePaused: false,
              settings: {},
              revision: 1,
              createdAt: ts,
              updatedAt: ts
            };
          },
          submit: async () => {
            throw new ChatModuleError('input_conflict', 'used elsewhere', 'input_conflict');
          },
          readInput: async (_cid: string, inputId: string) => ({
            inputId,
            chatId: otherChatId,
            status: 'accepted'
          }),
          subscribeRecords: () => () => undefined
        }
      } as never,
      cliAuth: new CliAuthManager({ dataDir: unitDataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 10,
      maxCoalesceWindowMs: 20
    });

    try {
      unitDb.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'spec', ?, 'b1', 1, 'running', 0, 0, '[]', ?, ?)`
        )
        .run('dsp_r3_err', pId, wId, 'Err', unitDataDir, ts, ts);

      await coordUnit.markDone({ callerMode: 'agent_session', callerChatId: wId, summary: 'done' });
      await new Promise((r) => setTimeout(r, 120));
      expect(coordUnit.getDispatch('dsp_r3_err')?.pendingWakeup).toBe(true);

      // Conflict owned by otherChatId must NOT clear pending_wakeup!
      mode = 'other_chat_conflict';
      await coordUnit.markDone({ callerMode: 'agent_session', callerChatId: wId, summary: 'done 2' });
      await new Promise((r) => setTimeout(r, 120));
      expect(coordUnit.getDispatch('dsp_r3_err')?.pendingWakeup).toBe(true);

      // Genuine ChatModuleError('chat_not_found') clears cleanly
      mode = 'chat_not_found';
      await coordUnit.markDone({ callerMode: 'agent_session', callerChatId: wId, summary: 'done 3' });
      await waitForCondition(() => coordUnit.getDispatch('dsp_r3_err')?.pendingWakeup === false, 1_500, 15);
    } finally {
      coordUnit.close();
      unitDb.close();
    }
  });

  it('R3-04: DispatchCoordinator paginates inputs past 100 entries to detect interrupted pause blocker accurately', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r3-page-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const parentId2 = randomUUID();
    const workerId = randomUUID();
    const workerId2 = randomUUID();
    const ts = new Date().toISOString();

    // 102 inputs: 1..100 succeeded, 101 interrupted (paused), 102 pending active_input_id
    const allWorkerInputs: Array<{
      readonly inputId: string;
      readonly chatId: string;
      readonly status: string;
      readonly queueOrder: number;
    }> = [];
    for (let order = 1; order <= 100; order += 1) {
      allWorkerInputs.push({ inputId: randomUUID(), chatId: workerId, status: 'succeeded', queueOrder: order });
    }
    allWorkerInputs.push({ inputId: randomUUID(), chatId: workerId, status: 'interrupted', queueOrder: 101 });
    const pendingLastId = randomUUID();
    allWorkerInputs.push({ inputId: pendingLastId, chatId: workerId, status: 'pending', queueOrder: 102 });

    // Cross-page boundary (201 inputs): 1..199 succeeded, 200 interrupted (tail of page 1), 201 pending (page 2)
    const multiPageInputs: Array<{
      readonly inputId: string;
      readonly chatId: string;
      readonly status: string;
      readonly queueOrder: number;
    }> = [];
    for (let order = 1; order <= 199; order += 1) {
      multiPageInputs.push({ inputId: randomUUID(), chatId: workerId2, status: 'succeeded', queueOrder: order });
    }
    multiPageInputs.push({ inputId: randomUUID(), chatId: workerId2, status: 'interrupted', queueOrder: 200 });
    const pendingLastId2 = randomUUID();
    multiPageInputs.push({ inputId: pendingLastId2, chatId: workerId2, status: 'pending', queueOrder: 201 });

    const parentWakeups = new Map<string, string[]>();
    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: id === workerId || id === workerId2 ? 'Worker' : 'Parent',
            status: 'active',
            queuePaused: id === workerId || id === workerId2,
            settings: {},
            revision: 1,
            createdAt: ts,
            updatedAt: ts
          }),
          inputs: async (id: string, opts: { afterOrder?: number; limit?: number } = {}) => {
            const after = opts.afterOrder ?? 0;
            const limit = Math.min(opts.limit ?? 100, 200);
            const source = id === workerId2 ? multiPageInputs : allWorkerInputs;
            return source.filter((item) => item.queueOrder > after).slice(0, limit);
          },
          submit: async (id: string, input: { readonly text: string }) => {
            const list = parentWakeups.get(id) ?? [];
            list.push(input.text);
            parentWakeups.set(id, list);
            return { inputId: randomUUID(), status: 'accepted' };
          },
          subscribeRecords: () => () => undefined
        }
      } as never,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 25
    });

    try {
      const insertStmt = db.db.prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          active_input_id, pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'spec', ?, ?, 1, 'running', ?, 0, 0, '[]', ?, ?)`
      );
      insertStmt.run('dsp_r3_page', parentId, workerId, 'Paged', dataDir, 'b1', pendingLastId, ts, ts);
      insertStmt.run('dsp_r3_page2', parentId2, workerId2, 'Paged2', dataDir, 'b2', pendingLastId2, ts, ts);

      coordinator.start();

      await waitForCondition(
        () =>
          (parentWakeups.get(parentId)?.length ?? 0) === 1 &&
          (parentWakeups.get(parentId2)?.length ?? 0) === 1,
        2_000,
        15
      );
      await new Promise((r) => setTimeout(r, 100));
      expect(parentWakeups.get(parentId)).toHaveLength(1);
      expect(parentWakeups.get(parentId)![0]).toContain('worker_turn_interrupted');
      expect(parentWakeups.get(parentId2)).toHaveLength(1);
      expect(parentWakeups.get(parentId2)![0]).toContain('worker_turn_interrupted');
      expect(coordinator.getDispatch('dsp_r3_page')?.escalationReason).toBe('worker_turn_interrupted');
      expect(coordinator.getDispatch('dsp_r3_page2')?.escalationReason).toBe('worker_turn_interrupted');
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('R3-05: strict explicit --path creates & lists consistent isManaged=true via ledger while rejecting outward escape symlinks under alias/real-sub', async () => {
    const dataDir = temporaryDirectory('sidera-m2-r3-mgt-data-');
    const realTarget = realpathSync(temporaryDirectory('sidera-m2-r3-mgt-real-'));
    const realSub = path.join(realTarget, 'real-sub');
    mkdirSync(realSub, { recursive: true });
    const aliasBase = temporaryDirectory('sidera-m2-r3-mgt-alias-');
    const aliasLink = path.join(aliasBase, 'alias');
    symlinkSync(realTarget, aliasLink);
    const rootViaAlias = path.join(aliasLink, 'real-sub');

    const outsideDir = realpathSync(temporaryDirectory('sidera-m2-r3-mgt-out-'));
    const outsideExistingChild = path.join(outsideDir, 'existing-child');
    mkdirSync(outsideExistingChild, { recursive: true });

    const repoInside = initGitRepo(path.join(rootViaAlias, 'app-repo'));
    const fake = createControllableOarAdapter();
    const app = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      projectRoots: [rootViaAlias],
      strictProjectRoots: true
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const explicitWt = path.join(rootViaAlias, 'explicit-managed-wt');
    const created = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'explicit-mgt',
        '--branch',
        'feat/r3-explicit-mgt',
        '--path',
        explicitWt,
        '--repo',
        repoInside
      ],
      dataDir
    );
    expect(created.code, created.rawStderr).toBe(0);
    expect(created.data.isManaged).toBe(true);
    const canonicalExplicitWt = String(created.data.path);

    // Manual external git worktree add inside sandbox must remain isManaged: false
    const manualWt = path.join(realSub, 'manual-external-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/r3-manual-ext', manualWt, 'HEAD'], {
      cwd: repoInside
    });

    const listed = await runCliJson(['worktree', 'list', '--repo', repoInside], dataDir);
    expect(listed.code, listed.rawStderr).toBe(0);
    const listedItems = listed.data.worktrees as unknown as Array<{
      readonly path: string;
      readonly isManaged: boolean;
      readonly isMain: boolean;
    }>;
    const foundExplicit = listedItems.find((w) => w.path === canonicalExplicitWt);
    const foundManual = listedItems.find((w) => w.path === manualWt);
    expect(foundExplicit?.isManaged).toBe(true);
    expect(foundManual?.isManaged).toBe(false);

    // Removing removes entry from managed-worktree-ledger.json cleanly
    const ledgerPath = path.join(realpathSync(dataDir), 'managed-worktree-ledger.json');
    expect((JSON.parse(readFileSync(ledgerPath, 'utf8')) as { paths: string[] }).paths).toContain(
      canonicalExplicitWt
    );
    const rmRes = await runCliJson(
      ['worktree', 'rm', 'feat/r3-explicit-mgt', '--repo', repoInside],
      dataDir
    );
    expect(rmRes.code, rmRes.rawStderr).toBe(0);
    expect((JSON.parse(readFileSync(ledgerPath, 'utf8')) as { paths: string[] }).paths).not.toContain(
      canonicalExplicitWt
    );

    // Outward escape symlink inside alias/real-sub is rejected with 403 workspace_symlink_refused
    const escapeLink = path.join(realSub, 'escape-out');
    symlinkSync(outsideDir, escapeLink);
    const escapeDirect = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'esc1',
        '--path',
        path.join(rootViaAlias, 'escape-out'),
        '--repo',
        repoInside
      ],
      dataDir
    );
    expect(escapeDirect.code).toBe(1);
    expect(escapeDirect.error?.code).toBe('workspace_symlink_refused');

    const escapeNested = await runCliJson(
      [
        'worktree',
        'create',
        '--name',
        'esc2',
        '--path',
        path.join(rootViaAlias, 'escape-out', 'existing-child', 'escaped-wt'),
        '--repo',
        repoInside
      ],
      dataDir
    );
    expect(escapeNested.code).toBe(1);
    expect(escapeNested.error?.code).toBe('workspace_symlink_refused');
  });

  it('RES-01: worktree removal mutex blocks concurrent dispatch/chat sends and secondary settle recheck prevents deleting restarted chats', async () => {
    // 1) E2E removal-window mutex: Chat A (settled) + Chat B (1.2s slow abort) share one worktree;
    //    sending to Chat A via dispatch send or chat send during B stop wait returns 409 worktree_removal_in_progress.
    const dataDir = temporaryDirectory('sidera-m2-res01-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-res01-repo-'));
    const slowSessionIds = new Set<string>();
    let abortStarted = false;

    const fake = createControllableOarAdapter({
      onPrompt: async ({ env }) => {
        if (env?.SIDERA_TEST_SLOW === '1') {
          return 'hold';
        }
        return 'hold';
      },
      onAbort: ({ sessionId, interruptTurn }) => {
        if (slowSessionIds.has(sessionId)) {
          abortStarted = true;
          setTimeout(() => {
            interruptTurn();
          }, 900);
          return;
        }
        queueMicrotask(() => interruptTurn());
      }
    });

    const app = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      dispatchQuietWindowMs: 40
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app, 'codex', dataDir, 'RES01-Role');
    const coord = await app.modules.chat.service.create({
      roleId,
      title: 'Coord RES01',
      workspaceDirectory: repoDir
    });
    const started = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'Fast Settled Worker A',
        '--worktree',
        'new',
        '--repo',
        repoDir,
        '--branch',
        'dispatch/res01-shared',
        '--parent',
        coord.chatId,
        '--spec',
        'Worker A settles cleanly'
      ],
      dataDir,
      { cwd: repoDir }
    );
    expect(started.code, started.rawStderr).toBe(0);
    const dspA = String(started.data.dispatchId);
    const chatA = String(started.data.subtaskChatId);
    const sharedWt = String(started.data.worktreePath);

    await waitForCondition(() => fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === chatA));
    const promptA = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === chatA)!;
    const workerAEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SIDERA_AGENT_MANAGED: '1',
      SIDERA_URL: app.cliAuth.baseUrl,
      SIDERA_CALLER_TOKEN: String(promptA.env!.SIDERA_CALLER_TOKEN),
      SIDERA_CHAT_ID: chatA,
      SIDERA_DISPATCH_ID: dspA
    };
    await runCliJson(['dispatch', 'done', '--summary', 'A finished'], dataDir, {
      env: workerAEnv,
      cwd: sharedWt
    });
    fake.resolveHeldSession(promptA.sessionId, 'completed');
    await runCliJson(['chat', 'wait', '--chat', chatA, '--timeout', '5'], dataDir);

    // Bind slow Chat B to the SAME worktree and hold its turn
    const chatB = await app.modules.chat.service.create({
      roleId,
      title: 'Slow Worker B',
      directory: sharedWt,
      parentChatId: coord.chatId
    });
    await app.modules.chat.service.submit(chatB.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'Hold B cleanly'
    });
    await waitForCondition(() =>
      fake.prompts.some((p) => p.env?.SIDERA_CHAT_ID === chatB.chatId)
    );
    const promptB = fake.prompts.find((p) => p.env?.SIDERA_CHAT_ID === chatB.chatId)!;
    slowSessionIds.add(promptB.sessionId);
    await waitForCondition(async () => (await app.modules.chat.service.read(chatB.chatId)).currentInputId !== undefined);

    const rmPromise = runCliJson(
      ['worktree', 'rm', 'dispatch/res01-shared', '--repo', repoDir, '--force', '--archive-chats'],
      dataDir
    );
    await waitForCondition(() => abortStarted, 3_000, 15);

    const restartDispatch = await runCliJson(
      ['dispatch', 'send', dspA, '--body', 'Should fail while removing'],
      dataDir
    );
    expect(restartDispatch.code).toBe(1);
    expect(restartDispatch.error?.code).toBe('worktree_removal_in_progress');

    const restartChat = await runCliJson(
      ['chat', 'send', '--chat', chatA, '--text', 'Should fail chat send while removing'],
      dataDir
    );
    expect(restartChat.code).toBe(1);
    expect(restartChat.error?.code).toBe('worktree_removal_in_progress');

    const rmResult = await rmPromise;
    expect(rmResult.code, rmResult.rawStderr).toBe(0);
    expect(rmResult.data.archivedChatIds).toEqual(expect.arrayContaining([chatA, chatB.chatId]));
    expect(existsSync(sharedWt)).toBe(false);

    // 2) Unit test: out-of-band external restart of Chat A during slow stop of Chat B is caught
    //    by secondary pre-delete settle check -> 409 worktree_chat_stop_timeout, preserves directory & auth,
    //    and blocks replyToQuestion while removal is in progress.
    const unitDataDir = temporaryDirectory('sidera-m2-res01-unit-data-');
    const unitRepo = initGitRepo(realpathSync(temporaryDirectory('sidera-m2-res01-unit-repo-')));
    const db = openDatabase({
      dataDir: unitDataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const registry = new WorkspaceRootRegistry({ dataDir: unitDataDir, projectRoots: [unitRepo] });
    const chatAId = randomUUID();
    const chatBId = randomUUID();
    const parentId = randomUUID();
    const bInputId = randomUUID();
    const bExecId = randomUUID();
    const bListeners = new Set<() => void>();

    let chatARestarted = false;
    let chatBSettled = false;
    let wtDirPath = '';

    const unitChat = {
      service: {
        list: async () => [
          {
            chatId: chatAId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Chat A',
            directory: wtDirPath,
            status: 'active',
            queuePaused: false,
            ...(chatARestarted ? { currentInputId: randomUUID(), currentExecutionId: randomUUID() } : {}),
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          {
            chatId: chatBId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Chat B',
            directory: wtDirPath,
            status: 'active',
            queuePaused: false,
            ...(chatBSettled ? {} : { currentInputId: bInputId, currentExecutionId: bExecId }),
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        read: async (id: string) => ({
          chatId: id,
          parentChatId: parentId,
          roleId: randomUUID(),
          title: id === chatAId ? 'Chat A' : 'Chat B',
          directory: wtDirPath,
          status: 'active',
          queuePaused: false,
          ...(id === chatAId && chatARestarted
            ? { currentInputId: randomUUID(), currentExecutionId: randomUUID() }
            : id === chatBId && !chatBSettled
              ? { currentInputId: bInputId, currentExecutionId: bExecId }
              : {}),
          settings: {},
          revision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        inputs: async (id: string) =>
          id === chatAId && chatARestarted
            ? [{ inputId: randomUUID(), chatId: chatAId, status: 'running', queueOrder: 1 }]
            : id === chatBId && !chatBSettled
              ? [{ inputId: bInputId, chatId: chatBId, status: 'running', queueOrder: 1 }]
              : [],
        stop: async (id: string) => {
          if (id === chatBId) {
            // While removeWorktree waits for B, sendToWorker on sibling chatA must hit 409 worktree_removal_in_progress!
            await expect(
              coordinator.sendToWorker({
                callerMode: 'local_owner',
                dispatchId: 'dsp_res01_a',
                body: 'restart while removing'
              })
            ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_removal_in_progress' });
            setTimeout(() => {
              chatARestarted = true;
              chatBSettled = true;
              for (const l of bListeners) l();
            }, 40);
          }
          return { operationId: randomUUID(), chatId: id, status: 'accepted', reasonCode: 'stop_requested' };
        },
        subscribeRecords: (id: string, l: () => void) => {
          if (id === chatBId) bListeners.add(l);
          return () => bListeners.delete(l);
        }
      }
    } as never;

    const mgr = new WorktreeManager({ dataDir: unitDataDir, workspaceRoots: registry, chat: unitChat });
    const wt2 = await mgr.createWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      name: 'res01-unit',
      branch: 'feat/res01-unit',
      repo: unitRepo
    });
    wtDirPath = wt2.path;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: unitChat,
      cliAuth: new CliAuthManager({ dataDir: unitDataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 50,
      isWorktreeRemovalInProgress: (dir) => mgr.isWorktreeRemovalInProgress(dir)
    });
    const ts = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'A', 'spec', ?, 'feat/res01-unit', 1, 'running', 0, 0, '[]', ?, ?)`
      )
      .run('dsp_res01_a', parentId, chatAId, wtDirPath, ts, ts);
    const askedA = await coordinator.markAsk({
      callerMode: 'agent_session',
      callerChatId: chatAId,
      question: 'Pending question on A'
    });

    try {
      await expect(
        mgr.removeWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          target: 'feat/res01-unit',
          repo: unitRepo,
          force: true,
          onBeforeForceStopChat: (id) => coordinator.forceStopDispatchForChat(id)
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_chat_stop_timeout' });

      expect(existsSync(wtDirPath)).toBe(true);
      expect(registry.isManagedWorktree(wtDirPath)).toBe(true);
      expect(coordinator.getDispatch('dsp_res01_a')?.status).toBe('waiting_answer');
      expect(coordinator.getDispatch('dsp_res01_a')?.pendingQuestionId).toBe(askedA.questionId);

      coordinator.setWorktreeRemovalGuard((dir) => dir === wtDirPath);
      await expect(
        coordinator.replyToQuestion({
          callerMode: 'local_owner',
          questionId: askedA.questionId,
          body: 'reply while removal guard active'
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_removal_in_progress' });
      coordinator.setWorktreeRemovalGuard((dir) => mgr.isWorktreeRemovalInProgress(dir));
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('RES-02: stop-timeout rollback of waiting_answer dispatch reschedules parent wakeup once without extra events', async () => {
    const dataDir = temporaryDirectory('sidera-m2-res02-data-');
    const repoDir = initGitRepo(realpathSync(temporaryDirectory('sidera-m2-res02-repo-')));
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const registry = new WorkspaceRootRegistry({ dataDir, projectRoots: [repoDir] });
    const parentId = randomUUID();
    const askWorkerId = randomUUID();
    const slowChatId = randomUUID();
    const slowInputId = randomUUID();
    const slowExecId = randomUUID();
    const submittedWakeups: Array<{ readonly inputId: string; readonly text: string }> = [];
    let wtDir = '';

    const fakeChat = {
      service: {
        list: async () => [
          {
            chatId: askWorkerId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Ask Worker',
            directory: wtDir,
            status: 'active',
            queuePaused: false,
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          },
          {
            chatId: slowChatId,
            parentChatId: parentId,
            roleId: randomUUID(),
            title: 'Never Stop Chat',
            directory: wtDir,
            status: 'active',
            queuePaused: false,
            currentInputId: slowInputId,
            currentExecutionId: slowExecId,
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }
        ],
        read: async (id: string) => ({
          chatId: id,
          parentChatId: parentId,
          roleId: randomUUID(),
          title: id,
          directory: wtDir,
          status: 'active',
          queuePaused: false,
          ...(id === slowChatId
            ? { currentInputId: slowInputId, currentExecutionId: slowExecId }
            : {}),
          settings: {},
          revision: 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }),
        inputs: async (id: string) =>
          id === slowChatId
            ? [{ inputId: slowInputId, chatId: slowChatId, status: 'running', queueOrder: 1 }]
            : [],
        stop: async (id: string) => ({
          operationId: randomUUID(),
          chatId: id,
          status: 'accepted',
          reasonCode: 'stop_requested'
        }),
        submit: async (_id: string, input: { readonly inputId: string; readonly text: string }) => {
          submittedWakeups.push(input);
          return { inputId: input.inputId, status: 'accepted' };
        },
        subscribeRecords: () => () => undefined
      }
    } as never;

    const mgr = new WorktreeManager({ dataDir, workspaceRoots: registry, chat: fakeChat });
    const wt = await mgr.createWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      name: 'res02-wt',
      branch: 'feat/res02-wt',
      repo: repoDir
    });
    wtDir = wt.path;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: fakeChat,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 50,
      maxCoalesceWindowMs: 100
    });
    const ts = new Date().toISOString();
    db.db
      .prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'Ask Timeout', 'spec', ?, 'feat/res02-wt', 1, 'running', 0, 0, '[]', ?, ?)`
      )
      .run('dsp_res02_ask', parentId, askWorkerId, wtDir, ts, ts);

    try {
      // Worker asks question (pending_wakeup = 1, 50ms alarm active); immediately trigger slow-stop rm!
      const asked = await coordinator.markAsk({
        callerMode: 'agent_session',
        callerChatId: askWorkerId,
        question: 'Confirm RES-02 wakeup recovery?'
      });
      await expect(
        mgr.removeWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          target: 'feat/res02-wt',
          repo: repoDir,
          force: true,
          onBeforeForceStopChat: (chatId) => coordinator.forceStopDispatchForChat(chatId)
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_chat_stop_timeout' });

      // Original 50ms alarm expired empty during 5s wait; rollback MUST reschedule & deliver WAITING_ANSWER once!
      await waitForCondition(() => submittedWakeups.length >= 1, 1_500, 15);
      await new Promise((r) => setTimeout(r, 150));
      expect(submittedWakeups).toHaveLength(1);
      expect(submittedWakeups[0]!.text).toContain('WAITING_ANSWER · dsp_res02_ask');
      expect(submittedWakeups[0]!.text).toContain(asked.questionId);
      expect(coordinator.getDispatch('dsp_res02_ask')?.pendingWakeup).toBe(false);
    } finally {
      coordinator.close();
      db.close();
    }
  }, 20_000);

  it('RES-03: non-throwing interruptAndSend returning stop.status unknown/failed throws 409 dispatch_interrupt_failed without caching 200', async () => {
    const appDataDir = temporaryDirectory('sidera-m2-res03-data-');
    const repoDir = initGitRepo(temporaryDirectory('sidera-m2-res03-repo-'));
    const fake = createControllableOarAdapter({ onPrompt: async () => 'hold' });
    const app = await createSideraApp({
      dataDir: appDataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20
    });
    openApps.push(app);
    await app.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedRole(app, 'codex', appDataDir, 'RES03-Role');
    const coord = await app.modules.chat.service.create({
      roleId,
      title: 'Coord RES03',
      workspaceDirectory: repoDir
    });
    const started = await runCliJson(
      [
        'dispatch',
        'start',
        '--title',
        'RES03 Interrupt Return',
        '--worktree',
        'new',
        '--repo',
        repoDir,
        '--branch',
        'dispatch/res03-ret',
        '--parent',
        coord.chatId,
        '--spec',
        'Hold turn'
      ],
      appDataDir,
      { cwd: repoDir }
    );
    expect(started.code, started.rawStderr).toBe(0);
    const dspId = String(started.data.dispatchId);
    const workerChatId = String(started.data.subtaskChatId);
    await waitForCondition(async () => (await app.modules.chat.service.read(workerChatId)).currentInputId !== undefined);

    const origInterrupt = app.modules.chat.service.interruptAndSend.bind(app.modules.chat.service);
    let returnStatus: 'unknown' | 'failed' = 'unknown';
    app.modules.chat.service.interruptAndSend = async (_chatId, inputId, req) => {
      const targetInput = await app.modules.chat.service.readInput(workerChatId, inputId);
      return {
        operationId: req.operationId,
        chatId: workerChatId,
        inputId,
        stop: {
          operationId: req.operationId,
          chatId: workerChatId,
          status: returnStatus,
          reasonCode: `mock_${returnStatus}`
        },
        input: targetInput,
        priority: {
          inputId,
          operationId: req.operationId,
          priority: 'selected'
        }
      };
    };

    try {
      for (const status of ['unknown', 'failed'] as const) {
        returnStatus = status;
        const opId = randomUUID();
        const text = `Enqueued despite ${status} interrupt`;
        const first = await runCliJson(
          ['dispatch', 'send', dspId, '--body', text, '--interrupt', '--retry-operation', opId],
          appDataDir
        );
        expect(first.code).toBe(1);
        expect(first.error?.code).toBe('dispatch_interrupt_failed');
        expect(first.error?.message).toContain(status);

        // Retrying same operationId must NOT return cached 200 OK
        const retry = await runCliJson(
          ['dispatch', 'send', dspId, '--body', text, '--interrupt', '--retry-operation', opId],
          appDataDir
        );
        expect(retry.code).toBe(1);
        expect(retry.error?.code).toBe('dispatch_interrupt_failed');

        const inputs = await app.modules.chat.service.inputs(workerChatId, { limit: 20 });
        expect(inputs.some((i) => i.text === text && i.status === 'pending')).toBe(true);
        const shown = (await runCliJson(['dispatch', 'show', dspId], appDataDir)).data;
        expect(shown.status).toBe('running');
      }
    } finally {
      app.modules.chat.service.interruptAndSend = origInterrupt;
    }
  });

  it('RES-04: WorktreeManager rejects corrupt/directory/symlink ledger before Git add and rolls back dir, git worktree & auth on write failure', async () => {
    const repoParent = realpathSync(temporaryDirectory('sidera-m2-res04-sbx-'));
    const repoDir = initGitRepo(path.join(repoParent, 'repo'));

    // 1) Ledger path is a directory -> fails preflight without creating worktree, git entry, or dynamic auth
    const dataDirDir = temporaryDirectory('sidera-m2-res04-dir-');
    mkdirSync(path.join(realpathSync(dataDirDir), 'managed-worktree-ledger.json'), { recursive: true });
    const regDir = new WorkspaceRootRegistry({ dataDir: dataDirDir, projectRoots: [repoParent] });
    const mgrDir = new WorktreeManager({
      dataDir: dataDirDir,
      workspaceRoots: regDir,
      chat: { service: { list: async () => [] } } as never
    });
    const target1 = path.join(repoParent, 'wt-res04-dir');
    await expect(
      mgrDir.createWorktree({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        name: 'res04-dir',
        branch: 'feat/res04-dir',
        targetPath: target1,
        repo: repoDir
      })
    ).rejects.toMatchObject({ statusCode: 500, code: 'worktree_ledger_corrupted' });
    expect(existsSync(target1)).toBe(false);
    expect(regDir.listAdditionalProjectRoots()).toEqual([]);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
    ).toEqual([`worktree ${repoDir}`]);

    // 2) Ledger path is a symlink -> rejects 403 workspace_symlink_refused cleanly
    const dataDirSym = temporaryDirectory('sidera-m2-res04-sym-');
    const realTargetJson = path.join(temporaryDirectory('sidera-m2-res04-ext-'), 'real.json');
    writeFileSync(realTargetJson, '{"version":1,"paths":[]}', 'utf8');
    symlinkSync(realTargetJson, path.join(realpathSync(dataDirSym), 'managed-worktree-ledger.json'));
    const regSym = new WorkspaceRootRegistry({ dataDir: dataDirSym, projectRoots: [repoParent] });
    const mgrSym = new WorktreeManager({
      dataDir: dataDirSym,
      workspaceRoots: regSym,
      chat: { service: { list: async () => [] } } as never
    });
    const target2 = path.join(repoParent, 'wt-res04-sym');
    await expect(
      mgrSym.createWorktree({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        name: 'res04-sym',
        branch: 'feat/res04-sym',
        targetPath: target2,
        repo: repoDir
      })
    ).rejects.toMatchObject({ statusCode: 403, code: 'workspace_symlink_refused' });
    expect(existsSync(target2)).toBe(false);
    expect(regSym.listAdditionalProjectRoots()).toEqual([]);

    // 3) Write-phase failure in non-strict mode (valid ledger preflight, git worktree add +
    //    authorizeManagedWorktree populate dynamic auth, read-only dataDir fails #writeManagedLedger
    //    with 500 worktree_ledger_write_failed) -> compensation must delete target dir, prune git
    //    worktree, revoke listAdditionalProjectRoots() back to [], and leave original ledger intact!
    const dataDirRo = temporaryDirectory('sidera-m2-res04-ro-');
    const canonicalDataDirRo = realpathSync(dataDirRo);
    writeFileSync(
      path.join(canonicalDataDirRo, 'managed-worktree-ledger.json'),
      JSON.stringify({ version: 1, paths: ['/existing/preserved'] }),
      'utf8'
    );
    const regRo = new WorkspaceRootRegistry({
      dataDir: canonicalDataDirRo,
      projectRoots: [repoParent],
      strictProjectRoots: false
    });
    const mgrRo = new WorktreeManager({
      dataDir: canonicalDataDirRo,
      workspaceRoots: regRo,
      chat: { service: { list: async () => [] } } as never
    });
    const target3 = path.join(repoParent, 'wt-res04-write-fail');
    chmodSync(canonicalDataDirRo, 0o500);
    try {
      await expect(
        mgrRo.createWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          name: 'res04-ro',
          branch: 'feat/res04-ro',
          targetPath: target3,
          repo: repoDir
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'worktree_ledger_write_failed' });
    } finally {
      chmodSync(canonicalDataDirRo, 0o700);
    }
    expect(existsSync(target3)).toBe(false);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
    ).toEqual([`worktree ${repoDir}`]);
    expect(regRo.listAdditionalProjectRoots()).toEqual([]);
    expect(
      (JSON.parse(readFileSync(path.join(canonicalDataDirRo, 'managed-worktree-ledger.json'), 'utf8')) as { paths: string[] }).paths
    ).toEqual(['/existing/preserved']);
  });

  it('RES-05: #scanInputsForSettlement accumulates last non-pending input across full-page 201..400 pending runs', async () => {
    const dataDir = temporaryDirectory('sidera-m2-res05-data-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const workerId = randomUUID();
    const ts = new Date().toISOString();

    // Exactly 400 inputs: 1..199 succeeded, 200 interrupted (paused), 201..400 full second page ALL pending!
    const inputs400: Array<{
      readonly inputId: string;
      readonly chatId: string;
      readonly status: string;
      readonly queueOrder: number;
    }> = [];
    for (let order = 1; order <= 199; order += 1) {
      inputs400.push({ inputId: randomUUID(), chatId: workerId, status: 'succeeded', queueOrder: order });
    }
    inputs400.push({ inputId: randomUUID(), chatId: workerId, status: 'interrupted', queueOrder: 200 });
    for (let order = 201; order <= 400; order += 1) {
      inputs400.push({ inputId: randomUUID(), chatId: workerId, status: 'pending', queueOrder: order });
    }
    const lastPendingId = inputs400[inputs400.length - 1]!.inputId;

    const wakeups: string[] = [];
    const coordinator = new DispatchCoordinator({
      db: db.db,
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: id === workerId ? 'Worker 400' : 'Parent 400',
            status: 'active',
            queuePaused: id === workerId,
            settings: {},
            revision: 1,
            createdAt: ts,
            updatedAt: ts
          }),
          inputs: async (_id: string, opts: { afterOrder?: number; limit?: number } = {}) => {
            const after = opts.afterOrder ?? 0;
            const limit = Math.min(opts.limit ?? 100, 200);
            return inputs400.filter((item) => item.queueOrder > after).slice(0, limit);
          },
          submit: async (_id: string, input: { readonly text: string }) => {
            wakeups.push(input.text);
            return { inputId: randomUUID(), status: 'accepted' };
          },
          subscribeRecords: () => () => undefined
        }
      } as never,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      quietWindowMs: 25
    });

    try {
      db.db
        .prepare(
          `INSERT INTO server_cli_dispatches (
            dispatch_id, parent_chat_id, worker_chat_id, title, spec,
            worktree_path, branch, managed_worktree, status,
            active_input_id, pending_wakeup, wakeup_seq, events_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'Paged 400', 'spec', ?, 'b400', 1, 'running', ?, 0, 0, '[]', ?, ?)`
        )
        .run('dsp_res05_400', parentId, workerId, dataDir, lastPendingId, ts, ts);

      coordinator.start();

      await waitForCondition(() => wakeups.length === 1, 2_000, 15);
      await new Promise((r) => setTimeout(r, 100));
      expect(wakeups).toHaveLength(1);
      expect(wakeups[0]).toContain('worker_turn_interrupted');
      expect(coordinator.getDispatch('dsp_res05_400')?.status).toBe('escalated');
      expect(coordinator.getDispatch('dsp_res05_400')?.escalationReason).toBe('worker_turn_interrupted');
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('RES-R2-01/02: WorktreeManager paginates settle check past 200 inputs so non-force rm rejects 201st pending and force rm stops queue before archiving', async () => {
    const dataDir = temporaryDirectory('sidera-m2-resr2-longq-data-');
    const repoParent = realpathSync(temporaryDirectory('sidera-m2-resr2-longq-sbx-'));
    const repoDir = initGitRepo(path.join(repoParent, 'repo'));
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [repoParent],
      strictProjectRoots: false
    });

    const longChatId = randomUUID();
    const longInputs: Array<{
      readonly inputId: string;
      readonly chatId: string;
      status: string;
      readonly queueOrder: number;
    }> = [];
    for (let order = 1; order <= 200; order += 1) {
      longInputs.push({ inputId: randomUUID(), chatId: longChatId, status: 'succeeded', queueOrder: order });
    }
    longInputs.push({ inputId: randomUUID(), chatId: longChatId, status: 'pending', queueOrder: 201 });

    let chatQueuePaused = false;
    let chatStatus: 'active' | 'archived' = 'active';
    let stopCalledCount = 0;
    let wtPath = '';

    const longChatService = {
      list: async () =>
        chatStatus === 'archived'
          ? []
          : [
              {
                chatId: longChatId,
                roleId: randomUUID(),
                title: 'Long Queue Chat',
                directory: wtPath,
                status: chatStatus,
                queuePaused: chatQueuePaused,
                settings: {},
                revision: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              }
            ],
      read: async () => ({
        chatId: longChatId,
        roleId: randomUUID(),
        title: 'Long Queue Chat',
        directory: wtPath,
        status: chatStatus,
        queuePaused: chatQueuePaused,
        settings: {},
        revision: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }),
      inputs: async (_id: string, opts: { afterOrder?: number; limit?: number } = {}) => {
        const after = opts.afterOrder ?? 0;
        const limit = Math.min(opts.limit ?? 100, 200);
        return longInputs.filter((item) => item.queueOrder > after).slice(0, limit);
      },
      stop: async () => {
        stopCalledCount += 1;
        chatQueuePaused = true;
        return { operationId: randomUUID(), chatId: longChatId, status: 'stopped', reasonCode: 'queue_paused' };
      },
      archive: async () => {
        chatStatus = 'archived';
        return { chatId: longChatId, status: 'archived', revision: 2 };
      },
      subscribeRecords: () => () => undefined
    } as never;

    const mgr = new WorktreeManager({
      dataDir,
      workspaceRoots: registry,
      chat: { service: longChatService } as never
    });

    const explicitTarget = path.join(repoParent, 'wt-long-queue-201');
    const created = await mgr.createWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      name: 'res-r2-longq',
      branch: 'feat/res-r2-longq',
      targetPath: explicitTarget,
      repo: repoDir
    });
    wtPath = created.path;

    // 1) listWorktrees reports running=true because #201 is unpaused pending beyond first page
    const listed = await mgr.listWorktrees({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      repo: repoDir
    });
    const targetEntry = listed.worktrees.find((w) => w.path === wtPath);
    expect(targetEntry?.isManaged).toBe(true);
    expect(targetEntry?.chats[0]?.running).toBe(true);

    // 2) Non-force rm rejects with 409 worktree_chat_busy and preserves dir, git worktree, and dynamic auth
    await expect(
      mgr.removeWorktree({
        caller: { mode: 'local_owner', orchestrationDepth: 0 },
        target: 'feat/res-r2-longq',
        repo: repoDir,
        force: false
      })
    ).rejects.toMatchObject({ statusCode: 409, code: 'worktree_chat_busy' });
    expect(stopCalledCount).toBe(0);
    expect(existsSync(wtPath)).toBe(true);
    expect(registry.isManagedWorktree(wtPath)).toBe(true);
    expect(registry.listAdditionalProjectRoots()).toContain(wtPath);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir, encoding: 'utf8' })
    ).toContain(wtPath);

    // 3) Force rm pauses queue via stop(), removes worktree & auth cleanly, and archives chat
    const forcedRm = await mgr.removeWorktree({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      target: 'feat/res-r2-longq',
      repo: repoDir,
      force: true,
      archiveChats: true
    });
    expect(stopCalledCount).toBe(1);
    expect(chatQueuePaused).toBe(true);
    expect(forcedRm.archivedChatIds).toEqual([longChatId]);
    expect(existsSync(wtPath)).toBe(false);
    expect(registry.listAdditionalProjectRoots()).toEqual([]);
  });

  it('RES-R3-01: fallback rmSync only removes the pinned directory on compensation git failure and preserves any swapped directory', async () => {
    // 1) Compensation git worktree remove --force fails (`.git` file missing inside pinned dir),
    //    while the pinned directory identity (canonicalPath, dev, ino) is unchanged:
    //    fallback rmSync must delete the created dir, prune git metadata, and revoke dynamic auth.
    const sandbox1 = realpathSync(temporaryDirectory('sidera-m2-resr3-same-'));
    const repoDir1 = initGitRepo(path.join(sandbox1, 'repo'));
    const dataDir1 = path.join(sandbox1, 'data');
    mkdirSync(dataDir1, { recursive: true });
    const reg1 = new WorkspaceRootRegistry({
      dataDir: dataDir1,
      projectRoots: [sandbox1],
      strictProjectRoots: false
    });
    const origRevoke1 = reg1.revokeManagedWorktree.bind(reg1);
    let sawRevokeCall1 = 0;
    let hookedTarget1 = '';
    reg1.revokeManagedWorktree = (worktreePath: string) => {
      origRevoke1(worktreePath);
      sawRevokeCall1 += 1;
      hookedTarget1 = worktreePath;
      unlinkSync(path.join(worktreePath, '.git'));
    };
    const mgr1 = new WorktreeManager({
      dataDir: dataDir1,
      workspaceRoots: reg1,
      chat: { service: { list: async () => [] } } as never
    });
    const target1 = path.join(sandbox1, 'wt-resr3-same');
    chmodSync(dataDir1, 0o500);
    try {
      await expect(
        mgr1.createWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          name: 'resr3-same',
          branch: 'feat/resr3-same',
          targetPath: target1,
          repo: repoDir1
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'worktree_ledger_write_failed' });
    } finally {
      chmodSync(dataDir1, 0o700);
    }
    expect(sawRevokeCall1).toBe(1);
    expect(hookedTarget1).toBe(target1);
    expect(existsSync(target1)).toBe(false);
    expect(reg1.isManagedWorktree(target1)).toBe(false);
    expect(reg1.listAdditionalProjectRoots()).toEqual([]);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir1, encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
    ).toEqual([`worktree ${repoDir1}`]);

    // 2) Before compensation git worktree remove --force runs, the path is replaced by a fresh
    //    ordinary directory (different ino) containing `keep.txt`:
    //    isPinnedRootStillValid(pinned) returns false, so replacement dir & `keep.txt` survive,
    //    git worktree metadata is still pruned, and dynamic auth is still revoked.
    const sandbox2 = realpathSync(temporaryDirectory('sidera-m2-resr3-swap-'));
    const repoDir2 = initGitRepo(path.join(sandbox2, 'repo'));
    const dataDir2 = path.join(sandbox2, 'data');
    mkdirSync(dataDir2, { recursive: true });
    const reg2 = new WorkspaceRootRegistry({
      dataDir: dataDir2,
      projectRoots: [sandbox2],
      strictProjectRoots: false
    });
    const origRevoke2 = reg2.revokeManagedWorktree.bind(reg2);
    const displacedDir = path.join(sandbox2, 'wt-resr3-displaced');
    let sawRevokeCall2 = 0;
    let originalIno = -1;
    let replacementIno = -1;
    reg2.revokeManagedWorktree = (worktreePath: string) => {
      origRevoke2(worktreePath);
      sawRevokeCall2 += 1;
      originalIno = statSync(worktreePath).ino;
      renameSync(worktreePath, displacedDir);
      mkdirSync(worktreePath, { mode: 0o700 });
      writeFileSync(path.join(worktreePath, 'keep.txt'), 'replaced-directory-must-survive\n', 'utf8');
      replacementIno = statSync(worktreePath).ino;
    };
    const mgr2 = new WorktreeManager({
      dataDir: dataDir2,
      workspaceRoots: reg2,
      chat: { service: { list: async () => [] } } as never
    });
    const target2 = path.join(sandbox2, 'wt-resr3-swap');
    chmodSync(dataDir2, 0o500);
    try {
      await expect(
        mgr2.createWorktree({
          caller: { mode: 'local_owner', orchestrationDepth: 0 },
          name: 'resr3-swap',
          branch: 'feat/resr3-swap',
          targetPath: target2,
          repo: repoDir2
        })
      ).rejects.toMatchObject({ statusCode: 500, code: 'worktree_ledger_write_failed' });
    } finally {
      chmodSync(dataDir2, 0o700);
    }
    expect(sawRevokeCall2).toBe(1);
    expect(originalIno).toBeGreaterThan(0);
    expect(replacementIno).toBeGreaterThan(0);
    expect(replacementIno).not.toBe(originalIno);
    expect(existsSync(displacedDir)).toBe(true);
    expect(existsSync(target2)).toBe(true);
    expect(statSync(target2).ino).toBe(replacementIno);
    expect(readFileSync(path.join(target2, 'keep.txt'), 'utf8')).toBe(
      'replaced-directory-must-survive\n'
    );
    expect(reg2.isManagedWorktree(target2)).toBe(false);
    expect(reg2.listAdditionalProjectRoots()).toEqual([]);
    expect(
      execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repoDir2, encoding: 'utf8' })
        .split('\n')
        .filter((l) => l.startsWith('worktree '))
    ).toEqual([`worktree ${repoDir2}`]);
  });
});

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { CliAuthManager, type AuthenticatedCliCaller } from '../src/cli/auth.js';
import { DispatchCoordinator, SERVER_CLI_MIGRATIONS } from '../src/cli/dispatch-coordinator.js';
import { runSideraCli } from '../src/cli/runner.js';
import { getBuiltinSkillGuide } from '../src/cli/skills-guides.js';
import { CLI_COMMAND_SPECS } from '../src/cli/specs.js';
import { UiEventBus, type UiEvent } from '../src/cli/ui-events.js';
import { WorktreeManager, isChatTurnSettled } from '../src/cli/worktree-manager.js';
import { openDatabase } from '../src/storage/database.js';
import { WorkspaceRootRegistry } from '../src/workspace-root-registry.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function tempDir(prefix = 'sidera-c2-'): string {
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
  writeFileSync(path.join(repoDir, 'README.md'), '# C2 Repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function listGitWorktreePaths(repoDir: string): string[] {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoDir,
    encoding: 'utf8'
  });
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => {
      const raw = line.slice('worktree '.length).trim();
      try {
        return realpathSync(raw);
      } catch {
        return path.resolve(raw);
      }
    });
}

function branchExists(repoDir: string, branch: string): boolean {
  try {
    execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
      cwd: repoDir
    });
    return true;
  } catch {
    return false;
  }
}

interface CapturedPrompt {
  readonly input: string;
  readonly sessionId: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function createHoldableOarAdapter(): {
  readonly adapter: OarRuntimeAdapter;
  readonly prompts: CapturedPrompt[];
  setHold: (matcher: ((input: string) => boolean) | undefined) => void;
  releaseHeld: () => void;
} {
  const prompts: CapturedPrompt[] = [];
  let holdMatcher: ((input: string) => boolean) | undefined;
  const heldCallbacks: Array<() => void> = [];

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
    providers: async () => [{ id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model' }]
    }),
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOptions) => {
      const env = (sessionOptions as { readonly env?: Record<string, string | undefined> }).env ?? {};
      const sessionId = sessionOptions.resume ?? randomUUID();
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
          prompts.push({ input, sessionId, env });
          const inputId = promptOpts?.inputId ?? randomUUID();
          const complete = () => {
            emit({ kind: 'text_delta', text: `Done: ${input.slice(0, 40)}` });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
          };
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            if (holdMatcher?.(input)) {
              heldCallbacks.push(complete);
            } else {
              complete();
            }
          });
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          while (heldCallbacks.length > 0) heldCallbacks.shift()!();
          return { kind: 'aborted' as const };
        },
        async setModel() {},
        async setEffort() {},
        async compact() {
          return { kind: 'compacted' as const };
        },
        async close() {}
      } as never;
    }
  };

  return {
    adapter,
    prompts,
    setHold: (matcher) => {
      holdMatcher = matcher;
    },
    releaseHeld: () => {
      while (heldCallbacks.length > 0) {
        heldCallbacks.shift()!();
      }
    }
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

async function waitForSettled(sidera: SideraApp, chatId: string, minInputs = 1): Promise<void> {
  await waitFor(async () => {
    const summary = await sidera.modules.chat.service.read(chatId);
    const inputs = await sidera.modules.chat.service.inputs(chatId, { limit: 100 });
    return inputs.length >= minInputs && isChatTurnSettled(summary, inputs);
  }, 8_000);
}

async function runCli(
  argv: readonly string[],
  dataDir: string,
  env?: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch
): Promise<{
  readonly code: number;
  readonly data?: any;
  readonly error?: { readonly code: string; readonly message: string; readonly httpStatus?: number };
  readonly rawStdout: string;
  readonly rawStderr: string;
}> {
  let stdout = '';
  let stderr = '';
  const code = await runSideraCli([...argv, '--data-dir', dataDir, '--json'], {
    env: env ?? { ...process.env },
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    }
  });
  const text = (code === 0 ? stdout : stderr).trim();
  let parsed: { ok?: boolean; data?: any; error?: any } | undefined;
  if (text.startsWith('{')) {
    try {
      parsed = JSON.parse(text) as { ok?: boolean; data?: any; error?: any };
    } catch {
      parsed = undefined;
    }
  }
  return { code, data: parsed?.data, error: parsed?.error, rawStdout: stdout, rawStderr: stderr };
}

function makeAgentEnv(
  sidera: SideraApp,
  chatId: string,
  roleId: string,
  workspaceDirectory: string,
  orchestrationDepth = 0,
  parentChatId?: string
): NodeJS.ProcessEnv {
  const token = sidera.cliAuth.mintAgentSessionToken({
    chatId,
    roleId,
    workspaceDirectory,
    orchestrationDepth,
    ...(parentChatId === undefined ? {} : { parentChatId })
  });
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? os.tmpdir(),
    SIDERA_AGENT_MANAGED: '1',
    SIDERA_URL: sidera.cliAuth.baseUrl,
    SIDERA_CALLER_TOKEN: token,
    SIDERA_CHAT_ID: chatId
  };
}

async function setupHarness() {
  const dataDir = tempDir('sidera-c2-data-');
  const rootParent = tempDir('sidera-c2-roots-');
  const repoA = initGitRepo(path.join(rootParent, 'repo-a'));
  const repoB = initGitRepo(path.join(rootParent, 'repo-b'));
  const fakeBin = path.join(tempDir('sidera-c2-bin-'), 'codex');
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const fake = createHoldableOarAdapter();

  const sidera = await createSideraApp({
    dataDir,
    runtimeOarAdapter: fake.adapter,
    chatTitleSummarizer: null,
    dispatchQuietWindowMs: 30,
    projectRoots: [realpathSync(rootParent)],
    strictProjectRoots: true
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
    avatar: 'pixel:manager'
  });
  const coderRole = await sidera.modules.catalog.service.createRole({
    name: 'Coder',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    avatar: 'pixel:coder'
  });
  const designerRole = await sidera.modules.catalog.service.createRole({
    name: 'Designer',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'full-access',
    avatar: 'pixel:designer'
  });
  const reviewerRole = await sidera.modules.catalog.service.createRole({
    name: 'Reviewer',
    runtimeConfigId: rc.runtimeConfigId,
    permissionMode: 'plan',
    avatar: 'pixel:reviewer'
  });

  const managerChat = await sidera.modules.chat.service.create({
    roleId: managerRole.roleId,
    title: 'Main Manager',
    directory: repoA
  });
  const managerEnv = makeAgentEnv(sidera, managerChat.chatId, managerRole.roleId, repoA, 0);

  return {
    dataDir,
    rootParent: realpathSync(rootParent),
    repoA,
    repoB,
    fake,
    sidera,
    managerRole,
    coderRole,
    designerRole,
    reviewerRole,
    managerChat,
    managerEnv
  };
}

describe('C2 Subtopic Single-Branch & Uniform Peer Session Recall', () => {
  it('supports idempotent ensureBranchWorktree, rehydration without -b, and fail-closed releaseCleanBranchWorktree', async () => {
    const h = await setupHarness();
    const workspaceRoots = new WorkspaceRootRegistry({
      dataDir: h.dataDir,
      projectRoots: [h.rootParent],
      strictProjectRoots: true
    });
    const mgr = new WorktreeManager({
      dataDir: h.dataDir,
      workspaceRoots,
      chat: h.sidera.modules.chat
    });
    const owner: AuthenticatedCliCaller = { mode: 'local_owner', orchestrationDepth: 0 };

    // 1. First ensureBranchWorktree creates a new branch worktree
    const first = await mgr.ensureBranchWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/login-flow',
      base: 'main'
    });
    expect(first.created).toBe(true);
    expect(first.rehydrated).toBe(false);
    expect(first.worktree.branch).toBe('feat/login-flow');
    expect(first.worktree.isManaged).toBe(true);
    expect(existsSync(first.worktree.path)).toBe(true);

    // Default createWorktree without reuseExistingBranch STILL fails with worktree_branch_conflict
    await expect(
      mgr.createWorktree({ caller: owner, repo: h.repoA, name: 'dup-login', branch: 'feat/login-flow' })
    ).rejects.toMatchObject({ code: 'worktree_branch_conflict' });

    // ensureBranchWorktree refuses the main worktree
    await expect(
      mgr.ensureBranchWorktree({ caller: owner, repo: h.repoA, branch: 'main' })
    ).rejects.toMatchObject({ code: 'worktree_branch_conflict' });

    // 2. Second ensureBranchWorktree (and createWorktree with reuseExistingBranch) returns existing idempotently
    const second = await mgr.ensureBranchWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/login-flow',
      base: 'main'
    });
    expect(second.created).toBe(false);
    expect(second.rehydrated).toBe(false);
    expect(second.worktree.path).toBe(first.worktree.path);
    expect(listGitWorktreePaths(h.repoA)).toHaveLength(2);

    const viaReuseFlag = await mgr.createWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/login-flow',
      reuseExistingBranch: true
    });
    expect(viaReuseFlag.path).toBe(first.worktree.path);

    // 3. Commit a file on feat/login-flow, then leave an untracked dirty file -> releaseCleanBranchWorktree refuses
    writeFileSync(path.join(first.worktree.path, 'login.ts'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', 'login.ts'], { cwd: first.worktree.path });
    execFileSync('git', ['commit', '-m', 'add login'], { cwd: first.worktree.path });
    const branchHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: first.worktree.path,
      encoding: 'utf8'
    }).trim();

    writeFileSync(path.join(first.worktree.path, 'scratch.tmp'), 'dirty', 'utf8');
    const dirtyRelease = await mgr.releaseCleanBranchWorktree({
      caller: owner,
      repoRoot: h.repoA,
      branch: 'feat/login-flow'
    });
    expect(dirtyRelease).toEqual({
      released: false,
      reason: 'worktree_dirty',
      path: first.worktree.path,
      branch: 'feat/login-flow'
    });
    expect(existsSync(first.worktree.path)).toBe(true);

    // Never release main or unmanaged user directories
    const mainRelease = await mgr.releaseCleanBranchWorktree({
      caller: owner,
      repoRoot: h.repoA,
      branch: 'main'
    });
    expect(mainRelease).toMatchObject({ released: false, reason: 'worktree_is_main' });

    const unmanagedDir = path.join(h.rootParent, 'manual-unmanaged-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/manual', unmanagedDir, 'HEAD'], { cwd: h.repoA });
    const unmanagedRelease = await mgr.releaseCleanBranchWorktree({
      caller: owner,
      repoRoot: h.repoA,
      branch: 'feat/manual'
    });
    expect(unmanagedRelease).toMatchObject({ released: false, reason: 'worktree_unmanaged' });
    expect(existsSync(unmanagedDir)).toBe(true);

    // 4. Clean the dirty file -> releaseCleanBranchWorktree removes checkout dir while keeping refs/heads/feat/login-flow
    rmSync(path.join(first.worktree.path, 'scratch.tmp'));
    const cleanRelease = await mgr.releaseCleanBranchWorktree({
      caller: owner,
      repoRoot: h.repoA,
      branch: 'feat/login-flow'
    });
    expect(cleanRelease).toEqual({
      released: true,
      removedPath: first.worktree.path,
      branch: 'feat/login-flow'
    });
    expect(existsSync(first.worktree.path)).toBe(false);
    expect(branchExists(h.repoA, 'feat/login-flow')).toBe(true);
    expect(
      execFileSync('git', ['rev-parse', 'refs/heads/feat/login-flow'], {
        cwd: h.repoA,
        encoding: 'utf8'
      }).trim()
    ).toBe(branchHead);

    // 5. Rehydrating checks out existing branch without -b and preserves commit history
    const rehydrated = await mgr.ensureBranchWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/login-flow',
      base: 'main'
    });
    expect(rehydrated.created).toBe(false);
    expect(rehydrated.rehydrated).toBe(true);
    expect(rehydrated.worktree.path).toBe(first.worktree.path);
    expect(existsSync(path.join(rehydrated.worktree.path, 'login.ts'))).toBe(true);
    expect(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: rehydrated.worktree.path,
        encoding: 'utf8'
      }).trim()
    ).toBe(branchHead);
  });

  it('reuses a single branch worktree and idle/archived peer sessions in dispatch start, while honoring --fresh and plan isolation', async () => {
    const h = await setupHarness();

    // 1. Concurrent dispatches on the same --branch share 1 worktree (Coder + Designer)
    const [dCoder1, dDesigner1] = await Promise.all([
      runCli(
        [
          'dispatch',
          'start',
          '--title',
          'Impl Auth API',
          '--role',
          'Coder',
          '--branch',
          'feat/auth',
          '--subtopic',
          '登录认证',
          '--spec',
          'Build login endpoint'
        ],
        h.dataDir,
        h.managerEnv
      ),
      runCli(
        [
          'dispatch',
          'start',
          '--title',
          'Style Login Form',
          '--role',
          'Designer',
          '--branch',
          'feat/auth',
          '--subtopic',
          '登录认证',
          '--spec',
          'Design login card'
        ],
        h.dataDir,
        h.managerEnv
      )
    ]);
    expect(dCoder1.code, dCoder1.rawStderr).toBe(0);
    expect(dDesigner1.code, dDesigner1.rawStderr).toBe(0);
    expect(dCoder1.data.worktreePath).toBe(dDesigner1.data.worktreePath);
    expect(dCoder1.data.workerChatId).not.toBe(dDesigner1.data.workerChatId);
    expect(dCoder1.data.reusedPeer).toBe(false);
    expect(dDesigner1.data.reusedPeer).toBe(false);
    expect(listGitWorktreePaths(h.repoA)).toHaveLength(2);

    const wtPath = String(dCoder1.data.worktreePath);
    const coderChatId = String(dCoder1.data.workerChatId);
    const designerChatId = String(dDesigner1.data.workerChatId);

    // Wait for initial prompts and mark Coder done
    await waitFor(() => h.fake.prompts.length >= 2);
    await waitForSettled(h.sidera, coderChatId, 1);
    await waitForSettled(h.sidera, designerChatId, 1);
    const done1 = await runCli(
      ['dispatch', 'done', '--dispatch', dCoder1.data.dispatchId, '--summary', 'Auth API ready'],
      h.dataDir
    );
    expect(done1.code, done1.rawStderr).toBe(0);

    // 2. Subsequent dispatch to Coder on feat/auth WITHOUT --fresh reuses coderChatId with a new dispatchId
    const dCoder2 = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'R2 Fix Validation',
        '--role',
        'Coder',
        '--branch',
        'feat/auth',
        '--spec',
        'Fix email check'
      ],
      h.dataDir,
      h.managerEnv
    );
    expect(dCoder2.code, dCoder2.rawStderr).toBe(0);
    expect(dCoder2.data.workerChatId).toBe(coderChatId);
    expect(dCoder2.data.dispatchId).not.toBe(dCoder1.data.dispatchId);
    expect(dCoder2.data.reusedPeer).toBe(true);
    expect(dCoder2.data.worktreePath).toBe(wtPath);

    await waitFor(async () => {
      const inputs = await h.sidera.modules.chat.service.inputs(coderChatId, { limit: 20 });
      return inputs.length === 2;
    });
    const done2 = await runCli(
      ['dispatch', 'done', '--dispatch', dCoder2.data.dispatchId, '--summary', 'R2 fixed'],
      h.dataDir
    );
    expect(done2.code, done2.rawStderr).toBe(0);

    // Wait until coderChatId settles before testing --fresh
    await waitForSettled(h.sidera, coderChatId, 2);

    // 3. Dispatch with --fresh creates a brand new chat while still sharing the same worktree
    const dCoderFresh = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Fresh Coder Pass',
        '--role',
        'Coder',
        '--branch',
        'feat/auth',
        '--fresh',
        '--spec',
        'Start fresh'
      ],
      h.dataDir,
      h.managerEnv
    );
    expect(dCoderFresh.code, dCoderFresh.rawStderr).toBe(0);
    expect(dCoderFresh.data.workerChatId).not.toBe(coderChatId);
    expect(dCoderFresh.data.reusedPeer).toBe(false);
    expect(dCoderFresh.data.worktreePath).toBe(wtPath);
    await waitForSettled(h.sidera, dCoderFresh.data.workerChatId, 1);
    await runCli(
      ['dispatch', 'done', '--dispatch', dCoderFresh.data.dispatchId, '--summary', 'Fresh done'],
      h.dataDir
    );

    // 4. Read-only `plan` Reviewer ALWAYS creates fresh independent chats even without --fresh
    const dRev1 = await runCli(
      ['dispatch', 'start', '--title', 'Review R1', '--role', 'Reviewer', '--branch', 'feat/auth', '--spec', 'Audit R1'],
      h.dataDir,
      h.managerEnv
    );
    expect(dRev1.code, dRev1.rawStderr).toBe(0);
    await waitForSettled(h.sidera, dRev1.data.workerChatId, 1);
    const dRev2 = await runCli(
      ['dispatch', 'start', '--title', 'Review R2', '--role', 'Reviewer', '--branch', 'feat/auth', '--spec', 'Audit R2'],
      h.dataDir,
      h.managerEnv
    );
    expect(dRev2.code, dRev2.rawStderr).toBe(0);
    expect(dRev2.data.workerChatId).not.toBe(dRev1.data.workerChatId);
    expect(dRev2.data.reusedPeer).toBe(false);
    expect(dRev2.data.worktreePath).toBe(wtPath);
    await waitForSettled(h.sidera, dRev2.data.workerChatId, 1);

    // 5. Archive branch & release clean worktree -> dispatch start rehydrates and unarchives/reuses peer!
    const archived = await runCli(
      ['worktree', 'archive-branch', '--branch', 'feat/auth'],
      h.dataDir,
      h.managerEnv
    );
    expect(archived.code, archived.rawStderr).toBe(0);
    expect(archived.data.worktreeReleased, JSON.stringify(archived.data)).toBe(true);
    expect(existsSync(wtPath)).toBe(false);

    const dAfterArchive = await runCli(
      ['dispatch', 'start', '--title', 'R3 After Archive', '--role', 'Coder', '--branch', 'feat/auth', '--spec', 'Resume after archive'],
      h.dataDir,
      h.managerEnv
    );
    expect(dAfterArchive.code, dAfterArchive.rawStderr).toBe(0);
    expect(dAfterArchive.data.rehydratedWorktree).toBe(true);
    expect(dAfterArchive.data.reusedPeer).toBe(true);
    expect(existsSync(dAfterArchive.data.worktreePath)).toBe(true);
    const resumedChat = await h.sidera.modules.chat.service.read(dAfterArchive.data.workerChatId);
    expect(resumedChat.status).toBe('active');
    expect(resumedChat.directory).toBe(dAfterArchive.data.worktreePath);
  });

  it('lists uniform peers, archives with dirty/busy guards and uiEvents, recalls individual/role/all peers with rehydration & prompt, and enforces auth scope', async () => {
    const h = await setupHarness();
    const events: UiEvent[] = [];
    const unsub = h.sidera.uiEvents.subscribe((ev) => events.push(ev));

    try {
      // Provision feat/pay with a custom slug name and two peer chats (Coder via dispatch, Designer via worktree spawn)
      const dCoder = await runCli(
        [
          'dispatch',
          'start',
          '--name',
          'custom-pay-slug',
          '--branch',
          'feat/pay',
          '--subtopic',
          '支付模块',
          '--title',
          'Pay Backend',
          '--role',
          'Coder',
          '--spec',
          'Implement charge'
        ],
        h.dataDir,
        h.managerEnv
      );
      expect(dCoder.code, dCoder.rawStderr).toBe(0);
      const wtPath = String(dCoder.data.worktreePath);
      expect(path.basename(wtPath)).toBe('custom-pay-slug');
      const coderChatId = String(dCoder.data.workerChatId);

      const dDesigner = await runCli(
        [
          'dispatch',
          'start',
          '--branch',
          'feat/pay',
          '--subtopic',
          '支付模块',
          '--title',
          'Pay UI',
          '--role',
          'Designer',
          '--spec',
          'Design checkout'
        ],
        h.dataDir,
        h.managerEnv
      );
      expect(dDesigner.code, dDesigner.rawStderr).toBe(0);
      const designerChatId = String(dDesigner.data.workerChatId);

      // Unrelated top-level human chat in repoA (must NOT be visible/mutable to depth-0 Manager)
      const humanChat = await h.sidera.modules.chat.service.create({
        roleId: h.coderRole.roleId,
        title: 'Human Scratch',
        directory: wtPath
      });

      await waitForSettled(h.sidera, coderChatId, 1);
      await waitForSettled(h.sidera, designerChatId, 1);
      await runCli(['dispatch', 'done', '--dispatch', dCoder.data.dispatchId, '--summary', 'done'], h.dataDir);
      await runCli(['dispatch', 'done', '--dispatch', dDesigner.data.dispatchId, '--summary', 'done'], h.dataDir);

      // Auth & security checks on /api/cli/worktrees/peers
      // 1) Web UI loopback without token -> 200 (sees all 3 chats including humanChat)
      const webPeers = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1' }
      });
      expect(webPeers.statusCode).toBe(200);
      expect(webPeers.json().data.peers.map((p: any) => p.chatId)).toHaveLength(3);

      // 2) Invalid or empty token -> 401 (NO fallback to local_owner!)
      const badTok = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': 'invalid' }
      });
      expect(badTok.statusCode).toBe(401);
      const emptyTok = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': '' }
      });
      expect(emptyTok.statusCode).toBe(401);

      // 3) Cross-origin rejected -> 403
      const badOrigin = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', origin: 'https://evil.example' }
      });
      expect(badOrigin.statusCode).toBe(403);

      // 4) depth=1 worker rejected -> 403 cli_orchestration_depth_exceeded
      const workerToken = h.sidera.cliAuth.mintAgentSessionToken({
        chatId: coderChatId,
        roleId: h.coderRole.roleId,
        parentChatId: h.managerChat.chatId,
        workspaceDirectory: wtPath,
        orchestrationDepth: 1
      });
      const workerPeers = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': workerToken }
      });
      expect(workerPeers.statusCode).toBe(403);
      expect(workerPeers.json().error.code).toBe('cli_orchestration_depth_exceeded');

      // 5) depth=0 Manager scoped to repoA: sees only its 2 direct children; rejected on repoB & unrelated chatId
      const mgrPeers = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': h.managerEnv.SIDERA_CALLER_TOKEN! }
      });
      expect(mgrPeers.statusCode).toBe(200);
      expect(mgrPeers.json().data.peers.map((p: any) => p.chatId).sort()).toEqual(
        [coderChatId, designerChatId].sort()
      );
      const crossRepo = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoB)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': h.managerEnv.SIDERA_CALLER_TOKEN! }
      });
      expect(crossRepo.statusCode).toBe(403);
      expect(crossRepo.json().error.code).toBe('cli_caller_scope_denied');

      const hijackRecall = await h.sidera.app.inject({
        method: 'POST',
        url: '/api/cli/worktrees/recall-branch',
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/json',
          'x-sidera-cli-token': h.managerEnv.SIDERA_CALLER_TOKEN!
        },
        payload: JSON.stringify({ project: h.repoA, branch: 'feat/pay', chatIds: [humanChat.chatId] })
      });
      expect(hijackRecall.statusCode).toBe(403);
      expect(hijackRecall.json().error.code).toBe('cli_caller_scope_denied');

      // 6) plan mode depth=0 can GET peers, blocked on POST archive-branch & recall-branch
      const planChat = await h.sidera.modules.chat.service.create({
        roleId: h.reviewerRole.roleId,
        title: 'Plan Root',
        directory: h.repoA
      });
      const planToken = h.sidera.cliAuth.mintAgentSessionToken({
        chatId: planChat.chatId,
        roleId: h.reviewerRole.roleId,
        workspaceDirectory: h.repoA,
        orchestrationDepth: 0
      });
      const planGet = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1', 'x-sidera-cli-token': planToken }
      });
      expect(planGet.statusCode).toBe(200);
      const planPost = await h.sidera.app.inject({
        method: 'POST',
        url: '/api/cli/worktrees/archive-branch',
        headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-sidera-cli-token': planToken },
        payload: JSON.stringify({ project: h.repoA, branch: 'feat/pay' })
      });
      expect(planPost.statusCode).toBe(403);
      expect(planPost.json().error.code).toBe('cli_plan_mode_readonly');

      // Busy guard during archive-branch (hold humanChat turn)
      h.fake.setHold((input) => input.includes('HOLD_ME'));
      await h.sidera.modules.chat.service.submit(humanChat.chatId, {
        inputId: randomUUID(),
        kind: 'message',
        text: 'HOLD_ME'
      });
      await waitFor(async () => (await h.sidera.modules.chat.service.read(humanChat.chatId)).currentExecutionId !== undefined);
      const busyArchive = await h.sidera.app.inject({
        method: 'POST',
        url: '/api/cli/worktrees/archive-branch',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ project: h.repoA, branch: 'feat/pay', chatIds: [coderChatId] })
      });
      expect(busyArchive.statusCode).toBe(200);
      expect(busyArchive.json().data).toMatchObject({
        archivedChatIds: [coderChatId],
        worktreeReleased: false,
        releaseSkipReason: 'worktree_busy'
      });
      expect(existsSync(wtPath)).toBe(true);

      h.fake.setHold(undefined);
      h.fake.releaseHeld();
      await waitForSettled(h.sidera, humanChat.chatId, 1);

      // Dirty guard during archive-branch
      writeFileSync(path.join(wtPath, 'uncommitted.txt'), 'keep me', 'utf8');
      const dirtyArchive = await h.sidera.app.inject({
        method: 'POST',
        url: '/api/cli/worktrees/archive-branch',
        headers: { host: '127.0.0.1', 'content-type': 'application/json' },
        payload: JSON.stringify({ project: h.repoA, branch: 'feat/pay' })
      });
      expect(dirtyArchive.statusCode).toBe(200);
      expect(dirtyArchive.json().data).toMatchObject({
        worktreeReleased: false,
        releaseSkipReason: 'worktree_dirty'
      });
      expect(dirtyArchive.json().data.archivedChatIds.sort()).toEqual([designerChatId, humanChat.chatId].sort());
      expect(existsSync(wtPath)).toBe(true);
      expect(events.some((e) => e.type === 'chats.changed' && e.reason === 'branch_archived')).toBe(true);

      // Clean and release via CLI `worktree archive-branch` (idempotent on already-archived chats!)
      rmSync(path.join(wtPath, 'uncommitted.txt'));
      const cleanArchive = await runCli(
        ['worktree', 'archive-branch', '--branch', 'feat/pay', '--project', h.repoA],
        h.dataDir
      );
      expect(cleanArchive.code, cleanArchive.rawStderr).toBe(0);
      expect(cleanArchive.data).toMatchObject({
        archivedChatIds: [],
        worktreeReleased: true,
        removedWorktreePath: wtPath,
        branch: 'feat/pay'
      });
      expect(existsSync(wtPath)).toBe(false);

      // Peers remain discoverable AFTER worktree disk directory was deleted!
      const afterReleasePeers = await h.sidera.app.inject({
        method: 'GET',
        url: `/api/cli/worktrees/peers?project=${encodeURIComponent(h.repoA)}&branch=feat%2Fpay`,
        headers: { host: '127.0.0.1' }
      });
      expect(afterReleasePeers.statusCode).toBe(200);
      expect(afterReleasePeers.json().data.worktreeExists).toBe(false);
      expect(afterReleasePeers.json().data.worktreePath).toBeNull();
      expect(afterReleasePeers.json().data.peers).toHaveLength(3);
      expect(afterReleasePeers.json().data.peers.every((p: any) => p.status === 'archived')).toBe(true);

      // Recall with --prompt on multiple targets rejects cleanly without mutating
      const badPrompt = await runCli(
        ['worktree', 'recall', '--branch', 'feat/pay', '--all', '--prompt', 'ambiguous', '--project', h.repoA],
        h.dataDir
      );
      expect(badPrompt.code).toBe(1);
      expect(badPrompt.error?.code).toBe('invalid_request');
      expect(existsSync(wtPath)).toBe(false);

      // Recall ONLY Designer with --prompt via CLI -> rehydrates at original custom-pay-slug & wakes Designer!
      const recallDesigner = await runCli(
        [
          'worktree',
          'recall',
          '--branch',
          'feat/pay',
          '--role',
          'Designer',
          '--prompt',
          'Polish button padding',
          '--project',
          h.repoA
        ],
        h.dataDir
      );
      expect(recallDesigner.code, recallDesigner.rawStderr).toBe(0);
      expect(recallDesigner.data.rehydrated).toBe(true);
      expect(recallDesigner.data.worktreePath).toBe(wtPath);
      expect(recallDesigner.data.recalledChatIds).toEqual([designerChatId]);
      expect(recallDesigner.data.primaryChatId).toBe(designerChatId);
      expect(existsSync(wtPath)).toBe(true);
      await waitFor(() => h.fake.prompts.some((p) => p.input === 'Polish button padding'));

      // Coder & humanChat stayed archived until recalled!
      expect((await h.sidera.modules.chat.service.read(coderChatId)).status).toBe('archived');
      expect((await h.sidera.modules.chat.service.read(designerChatId)).status).toBe('active');
      expect(events.some((e) => e.type === 'chats.changed' && e.reason === 'branch_recalled')).toBe(true);

      // Recall single Coder by --chat UUID -> unarchives Coder & keeps turn history
      const recallCoder = await runCli(
        ['worktree', 'recall', '--branch', 'feat/pay', '--chat', coderChatId, '--project', h.repoA],
        h.dataDir
      );
      expect(recallCoder.code, recallCoder.rawStderr).toBe(0);
      expect(recallCoder.data.rehydrated).toBe(false);
      expect(recallCoder.data.recalledChatIds).toEqual([coderChatId]);
      expect((await h.sidera.modules.chat.service.read(coderChatId)).status).toBe('active');
      const coderInputs = await h.sidera.modules.chat.service.inputs(coderChatId, { limit: 20 });
      expect(coderInputs).toHaveLength(1);
      expect(coderInputs[0]!.text).toContain('Implement charge');
    } finally {
      unsub();
    }
  });

  it('migrates server_cli_dispatches v2 -> v3 preserving data and enforcing single inflight dispatch per worker_chat_id', async () => {
    const dbDir = tempDir('sidera-c2-mig-');
    const preMigrations = SERVER_CLI_MIGRATIONS.filter(
      (m) => m.id === '0001-cli-dispatches' || m.id === '0002-cli-dispatch-wakeup-batch'
    );
    const first = openDatabase({
      dataDir: dbDir,
      migrations: [{ module: 'server', migrations: preMigrations }]
    });
    const now = '2026-12-15T00:00:00.000Z';
    const workerId = randomUUID();
    const parentId = randomUUID();
    first.db
      .prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          repo_root, worktree_path, branch, managed_worktree,
          status, active_input_id, pending_wakeup, last_event_kind,
          wakeup_seq, events_json, created_at, updated_at, wakeup_input_id, wakeup_batch_seq
        ) VALUES (?, ?, ?, 'T1', 'Spec 1', '/repo', '/repo/.wt/a', 'feat/a', 1, 'done', NULL, 0, 'done', 1, '[]', ?, ?, NULL, NULL)`
      )
      .run('dsp_legacy_1', parentId, workerId, now, now);
    first.close();

    // Re-open with full migrations including 0003-cli-peer-sessions
    const upgraded = openDatabase({
      dataDir: dbDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    try {
      const cliAuth = new CliAuthManager({ dataDir: dbDir });
      const uiEvents = new UiEventBus();
      const fakeChat = {
        service: {
          submit: async () => ({ status: 'accepted' }),
          subscribeRecords: () => () => undefined,
          read: async () => ({ chatId: workerId, status: 'active', settings: {}, queuePaused: false }),
          inputs: async () => []
        }
      } as never;
      const coordinator = new DispatchCoordinator({
        db: upgraded.db,
        chat: fakeChat,
        cliAuth,
        uiEvents
      });

      expect(coordinator.getDispatch('dsp_legacy_1')?.status).toBe('done');

      // Second dispatch on same workerChatId succeeds because dsp_legacy_1 is 'done'
      const d2 = await coordinator.startDispatch({
        parentChatId: parentId,
        workerChatId: workerId,
        title: 'T2',
        spec: 'Spec 2',
        repoRoot: '/repo',
        worktreePath: '/repo/.wt/a',
        branch: 'feat/a',
        managedWorktree: true
      });
      expect(d2.status).toBe('running');
      expect(coordinator.findByWorkerChatId(workerId)?.dispatchId).toBe(d2.dispatchId);

      // Third concurrent dispatch while d2 is running rejects with 409 dispatch_worker_busy
      await expect(
        coordinator.startDispatch({
          parentChatId: parentId,
          workerChatId: workerId,
          title: 'T3',
          spec: 'Spec 3',
          repoRoot: '/repo',
          worktreePath: '/repo/.wt/a',
          branch: 'feat/a',
          managedWorktree: true
        })
      ).rejects.toMatchObject({ statusCode: 409, code: 'dispatch_worker_busy' });

      coordinator.close();
    } finally {
      upgraded.close();
    }
  });

  it('keeps exact task * subcommand names, exposes worktree recall/archive-branch, forwards --autonomy to PATCH /api/task-space/board, and documents guides', async () => {
    const taskCommands = CLI_COMMAND_SPECS.filter((s) => s.command.startsWith('task '))
      .map((s) => s.command)
      .sort();
    expect(taskCommands).toEqual([
      'task blackboard',
      'task board',
      'task conventions',
      'task create',
      'task get',
      'task handoff',
      'task list',
      'task read-shared',
      'task search-shared',
      'task share-chat',
      'task update'
    ]);

    const worktreeCommands = CLI_COMMAND_SPECS.filter((s) => s.command.startsWith('worktree ')).map(
      (s) => s.command
    );
    expect(worktreeCommands).toEqual(
      expect.arrayContaining(['worktree recall', 'worktree archive-branch'])
    );

    const dataDir = tempDir('sidera-c2-cli-');
    // Invalid --autonomy value exits with code 2
    const badAutonomy = await runCli(
      ['task', 'conventions', '--project', '/tmp/demo', '--autonomy', 'invalid_mode'],
      dataDir,
      { SIDERA_URL: 'http://127.0.0.1:4519', SIDERA_CALLER_TOKEN: 'tok' }
    );
    expect(badAutonomy.code).toBe(2);

    // Valid --autonomy forwards conventions.autonomyMode to PATCH /api/task-space/board
    const calls: Array<{ url: string; method: string; body: any }> = [];
    const spyFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      });
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            displayName: 'demo',
            revision: 3,
            conventions: { autonomyMode: 'auto_until_merge_gate' }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const okAutonomy = await runCli(
      ['task', 'conventions', '--project', '/tmp/demo', '--autonomy', 'auto_until_merge_gate'],
      dataDir,
      { SIDERA_URL: 'http://127.0.0.1:4519', SIDERA_CALLER_TOKEN: 'tok' },
      spyFetch
    );
    expect(okAutonomy.code, okAutonomy.rawStderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:4519/api/task-space/board',
      method: 'PATCH',
      body: {
        project: '/tmp/demo',
        conventions: { autonomyMode: 'auto_until_merge_gate' }
      }
    });

    const cliGuide = getBuiltinSkillGuide('sidera-cli')!.content;
    const orchGuide = getBuiltinSkillGuide('orchestration')!.content;
    expect(cliGuide).toContain('worktree recall');
    expect(cliGuide).toContain('worktree archive-branch');
    expect(cliGuide).toContain('--fresh');
    expect(cliGuide).toContain('--autonomy');
    expect(orchGuide).toContain('1 Subtopic = 1 Git Branch');
    expect(orchGuide).toContain('plan_then_merge_gate');
    expect(orchGuide).toContain('auto_until_merge_gate');
    expect(orchGuide).toContain('full_local_auto');
    expect(orchGuide).toContain('git push');
  });

  it('R2-01: persists bindings on CLI archive-branch (including manual chats) and serves scoped GET /api/cli/worktrees/peer-bindings', async () => {
    const h = await setupHarness();
    const dChild = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Cleanup Auth',
        '--role',
        'Coder',
        '--branch',
        'feat/legacy-cli',
        '--subtopic',
        '旧认证清理',
        '--spec',
        'Remove legacy auth'
      ],
      h.dataDir,
      h.managerEnv
    );
    expect(dChild.code, dChild.rawStderr).toBe(0);
    const wtPath = String(dChild.data.worktreePath);
    const childChatId = String(dChild.data.workerChatId);
    await waitForSettled(h.sidera, childChatId, 1);
    await runCli(['dispatch', 'done', '--dispatch', dChild.data.dispatchId, '--summary', 'done'], h.dataDir);

    // Manual chat created directly inside the branch worktree (never dispatched)
    const manualChat = await h.sidera.modules.chat.service.create({
      roleId: h.coderRole.roleId,
      title: 'Manual Legacy Notes',
      subtopic: '旧认证清理',
      directory: wtPath
    });

    // Separate repoB chat archived via API to test ?project filtering & cross-repo isolation
    const mgrB = await h.sidera.modules.chat.service.create({
      roleId: h.managerRole.roleId,
      title: 'Repo B Manager',
      directory: h.repoB
    });
    const mgrBEnv = makeAgentEnv(h.sidera, mgrB.chatId, h.managerRole.roleId, h.repoB, 0);
    const dB = await runCli(
      ['dispatch', 'start', '--title', 'B Task', '--role', 'Coder', '--branch', 'feat/repo-b', '--spec', 'Do B'],
      h.dataDir,
      mgrBEnv
    );
    expect(dB.code, dB.rawStderr).toBe(0);
    const bChatId = String(dB.data.workerChatId);
    await waitForSettled(h.sidera, bChatId, 1);

    // Archive feat/legacy-cli via CLI (releasing clean worktree dir; no browser storage involved)
    const archived = await runCli(
      ['worktree', 'archive-branch', '--branch', 'feat/legacy-cli', '--project', h.repoA],
      h.dataDir
    );
    expect(archived.code, archived.rawStderr).toBe(0);
    expect(archived.data.worktreeReleased).toBe(true);
    expect(existsSync(wtPath)).toBe(false);

    // Loopback Web UI (no token) sees both dispatched & manual archived bindings + repoB with no-store
    const webAll = await h.sidera.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peer-bindings',
      headers: { host: '127.0.0.1' }
    });
    expect(webAll.statusCode).toBe(200);
    expect(String(webAll.headers['cache-control'] ?? '')).toContain('no-store');
    const allBindings = webAll.json().data.bindings;
    expect(allBindings[childChatId]).toEqual({
      repoRoot: h.repoA,
      branch: 'feat/legacy-cli',
      subtopic: '旧认证清理',
      isWorktree: true
    });
    expect(allBindings[manualChat.chatId]).toEqual({
      repoRoot: h.repoA,
      branch: 'feat/legacy-cli',
      subtopic: '旧认证清理',
      isWorktree: true
    });
    expect(allBindings[bChatId]).toMatchObject({
      repoRoot: h.repoB,
      branch: 'feat/repo-b',
      isWorktree: true
    });

    // Optional ?project filters to repoA only
    const webRepoA = await h.sidera.app.inject({
      method: 'GET',
      url: `/api/cli/worktrees/peer-bindings?project=${encodeURIComponent(h.repoA)}`,
      headers: { host: '127.0.0.1' }
    });
    expect(webRepoA.statusCode).toBe(200);
    expect(webRepoA.json().data.bindings[manualChat.chatId]).toBeDefined();
    expect(webRepoA.json().data.bindings[bChatId]).toBeUndefined();

    // Depth-0 Manager in repoA sees only its own child chat, not unrelated manualChat or repoB
    const mgrRes = await h.sidera.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peer-bindings',
      headers: { host: '127.0.0.1', authorization: `Bearer ${h.managerEnv.SIDERA_CALLER_TOKEN}` }
    });
    expect(mgrRes.statusCode).toBe(200);
    expect(mgrRes.json().data.bindings[childChatId]).toBeDefined();
    expect(mgrRes.json().data.bindings[manualChat.chatId]).toBeUndefined();
    expect(mgrRes.json().data.bindings[bChatId]).toBeUndefined();

    // Cross-repo query denied for Manager, depth-1 worker denied, invalid token 401
    const crossRepo = await h.sidera.app.inject({
      method: 'GET',
      url: `/api/cli/worktrees/peer-bindings?project=${encodeURIComponent(h.repoB)}`,
      headers: { host: '127.0.0.1', authorization: `Bearer ${h.managerEnv.SIDERA_CALLER_TOKEN}` }
    });
    expect(crossRepo.statusCode).toBe(403);
    expect(crossRepo.json().error.code).toBe('cli_caller_scope_denied');

    const workerEnv = makeAgentEnv(h.sidera, h.managerChat.chatId, h.coderRole.roleId, h.repoA, 1);
    const workerRes = await h.sidera.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peer-bindings',
      headers: { host: '127.0.0.1', authorization: `Bearer ${workerEnv.SIDERA_CALLER_TOKEN}` }
    });
    expect(workerRes.statusCode).toBe(403);
    expect(workerRes.json().error.code).toBe('cli_orchestration_depth_exceeded');

    const badTok = await h.sidera.app.inject({
      method: 'GET',
      url: '/api/cli/worktrees/peer-bindings',
      headers: { host: '127.0.0.1', authorization: 'Bearer invalid-token' }
    });
    expect(badTok.statusCode).toBe(401);
  });

  it('R2-02: serializes concurrent releaseCleanBranchWorktree and ensureBranchWorktree on the same (repo, branch) via shared lock', async () => {
    const h = await setupHarness();
    const workspaceRoots = new WorkspaceRootRegistry({
      dataDir: h.dataDir,
      projectRoots: [h.rootParent],
      strictProjectRoots: false
    });
    const mgr = new WorktreeManager({
      dataDir: h.dataDir,
      workspaceRoots,
      chat: h.sidera.modules.chat
    });
    const owner: AuthenticatedCliCaller = { mode: 'local_owner', orchestrationDepth: 0 };

    const initial = await mgr.ensureBranchWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/race-lock',
      base: 'main'
    });
    const wtPath = initial.worktree.path;
    expect(existsSync(wtPath)).toBe(true);

    // Interleave release + ensure concurrently in both launch orders
    for (let round = 0; round < 4; round += 1) {
      const releaseFirst = round % 2 === 0;
      const [relRes, ensRes] = releaseFirst
        ? await Promise.all([
            mgr.releaseCleanBranchWorktree({ caller: owner, repoRoot: h.repoA, branch: 'feat/race-lock' }),
            mgr.ensureBranchWorktree({ caller: owner, repo: h.repoA, branch: 'feat/race-lock' })
          ])
        : await (async () => {
            const [e, r] = await Promise.all([
              mgr.ensureBranchWorktree({ caller: owner, repo: h.repoA, branch: 'feat/race-lock' }),
              mgr.releaseCleanBranchWorktree({ caller: owner, repoRoot: h.repoA, branch: 'feat/race-lock' })
            ]);
            return [r, e] as const;
          })();
      expect(ensRes.worktree.branch).toBe('feat/race-lock');
      expect(ensRes.worktree.isManaged).toBe(true);

      const listed = await mgr.listWorktrees({ caller: owner, repo: h.repoA });
      const entry = listed.worktrees.find((w) => w.branch === 'feat/race-lock');
      // Regardless of which async git pre-check reached #withBranchEnsureLock first,
      // the lock strictly serializes both operations with zero orphan dir or revoked ledger:
      if (entry !== undefined) {
        expect(entry.isManaged).toBe(true);
        expect(entry.prunable).not.toBe(true);
        expect(existsSync(entry.path)).toBe(true);
        expect(ensRes.rehydrated).toBe(true);
      } else {
        expect(relRes).toMatchObject({ released: true, branch: 'feat/race-lock' });
        expect(existsSync(wtPath)).toBe(false);
      }
      // Git branch ref stays intact across all concurrent races
      const refCheck = execFileSync('git', ['rev-parse', '--verify', 'refs/heads/feat/race-lock'], {
        cwd: h.repoA,
        encoding: 'utf8'
      }).trim();
      expect(refCheck).toMatch(/^[0-9a-f]{40}$/);
    }

    // Final ensure cleanly rehydrates after last release
    const finalEnsured = await mgr.ensureBranchWorktree({
      caller: owner,
      repo: h.repoA,
      branch: 'feat/race-lock'
    });
    expect(existsSync(finalEnsured.worktree.path)).toBe(true);
    expect(finalEnsured.worktree.isManaged).toBe(true);
  });
});

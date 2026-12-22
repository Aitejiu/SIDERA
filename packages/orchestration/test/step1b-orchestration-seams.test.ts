import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentError,
  createAgentWorkspace,
  createFakeRuntime,
  type AgentPlugin,
  type AgentSession,
  type FakeRuntime,
  type RuntimeId,
  type RuntimePort
} from '@sidera/agent';
import {
  OrchestrationConflictError,
  OrchestrationValidationError,
  OrchestrationWorktreeError,
  createFakeActorHost,
  createL2ActorHost,
  createL3ActorMountPlugin,
  createOrchestrationHub,
  createSeatManager,
  createWorkspaceManager,
  type OrchestrationEvent
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0'
    }
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withProbeGate(fakeRuntime: FakeRuntime, gate: Promise<void>): RuntimePort {
  return new Proxy(fakeRuntime as unknown as RuntimePort, {
    get(target, prop, receiver) {
      if (prop === 'probe') {
        return async (runtimeId: RuntimeId) => {
          await gate;
          return fakeRuntime.probe(runtimeId);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function') {
        return (value as (...args: unknown[]) => unknown).bind(fakeRuntime);
      }
      return value;
    }
  });
}

function createGitRepoFixture(): { readonly repoDir: string; readonly mainSha: string } {
  const repoDir = makeTempDir('sdr-step1b-git-repo-');
  git(repoDir, ['init']);
  git(repoDir, ['checkout', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'step1b-test@example.test']);
  git(repoDir, ['config', 'user.name', 'Step1B Test']);
  writeFile(path.join(repoDir, 'base.txt'), 'base line\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'initial baseline']);
  const mainSha = git(repoDir, ['rev-parse', 'HEAD']).trim();
  return { repoDir, mainSha };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('step1b L3 actor mount plugin, shared workspace, bound sessions, and enqueue_if_busy', () => {
  it('reuses bound sessions, applies env and narrowed permissions, queues when busy, and settles inbox without duplicates', async () => {
    const externalDataDir = makeTempDir('sdr-step1b-shared-ws-');
    const cwd = makeTempDir('sdr-step1b-shared-cwd-');
    const worktreeCwd = makeTempDir('sdr-step1b-shared-worktree-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'manager first turn', replyText: 'manager first reply' },
        {
          matchText: 'manager busy turn',
          replyText: 'manager busy reply',
          barrierId: 'manager-busy-barrier'
        },
        { matchText: '# Wake for seat manager', replyText: 'manager wake reply' },
        { matchText: 'reviewer turn', replyText: 'reviewer reply' },
        { matchText: 'reviewer cross cwd', replyText: 'reviewer cross reply' }
      ]
    });
    const mountPlugin = createL3ActorMountPlugin();
    const workspace = createAgentWorkspace({
      dataDir: externalDataDir,
      runtime: fakeRuntime,
      plugins: [mountPlugin],
      handoff: false
    });
    try {
      const managerSession = await workspace.openSession({
        sessionId: 'chat_mgr_1',
        cwd,
        runtimeId: 'claude',
        title: 'Manager chat'
      });
      const reviewerSession = await workspace.openSession({
        sessionId: 'chat_rev_1',
        cwd,
        runtimeId: 'claude',
        title: 'Reviewer chat'
      });
      const firstTurn = await managerSession.send('manager first turn');
      expect(firstTurn.assistantText).toBe('manager first reply');
      expect(managerSession.id).toBe('chat_mgr_1');

      const host = createL2ActorHost({ workspace, mountPlugin });
      host.bindSession('alias-session', 'chat_mgr_1');
      expect(host.getBoundSessionId('alias-session')).toBe('chat_mgr_1');
      host.bindSession('alias-session', null);
      expect(host.getBoundSessionId('alias-session')).toBeUndefined();
      expect(host.getWorkspace()).toBe(workspace);
      expect(host.mountPlugin).toBe(mountPlugin);

      const hub = createOrchestrationHub({
        dataDir: makeTempDir('sdr-step1b-shared-hub2-'),
        actorHost: host
      });
      const events: OrchestrationEvent[] = [];
      const run = await hub.createRun({
        runId: 'seats-run',
        objective: 'Shared workspace bound sessions'
      });
      run.events((event) => events.push(event));

      await run.seats.registerSeat({
        seatId: 'manager',
        name: 'Manager',
        runtimeId: 'claude',
        boundSessionId: 'chat_mgr_1',
        wakeDeliveryMode: 'enqueue_if_busy'
      });
      await run.seats.registerSeat({
        seatId: 'reviewer',
        name: 'Reviewer',
        runtimeId: 'claude',
        permissions: { mode: 'read-only' },
        boundSessionId: 'chat_rev_1',
        env: { SIDERA_ROLE: 'reviewer' }
      });
      await run.start();

      const reviewerResult = await run.wakeSeat('reviewer', { prompt: 'reviewer turn' });
      expect(reviewerResult).toMatchObject({
        assistantText: 'reviewer reply',
        outcome: 'completed',
        sessionId: 'chat_rev_1'
      });
      expect(reviewerResult?.sessionId?.startsWith('l2-')).toBe(false);
      const reviewerOpens = fakeRuntime
        .getOpenedSessions()
        .filter((entry) => entry.options.env?.SIDERA_ROLE === 'reviewer');
      expect(reviewerOpens.length).toBeGreaterThanOrEqual(1);
      for (const opened of reviewerOpens) {
        expect(opened.options.permissions?.mode).toBe('read-only');
        expect(opened.options.env?.SIDERA_ROLE).toBe('reviewer');
        expect(opened.options.instructions?.appendSystemPrompt).toContain(
          'You are seat reviewer'
        );
      }
      const mappedReviewerSession = host.getSession('seat:seats-run:reviewer');
      expect(mappedReviewerSession?.id).toBe('chat_rev_1');

      const crossResult = await run.wakeSeat('reviewer', {
        prompt: 'reviewer cross cwd',
        cwd: worktreeCwd
      });
      expect(crossResult).toMatchObject({
        assistantText: 'reviewer cross reply',
        outcome: 'completed',
        sessionId: 'chat_rev_1'
      });
      expect(reviewerSession.state.cwd).toBe(path.resolve(worktreeCwd));
      const lastOpened = fakeRuntime.getLastOpenedSession('claude');
      expect(lastOpened?.options.cwd).toBe(path.resolve(worktreeCwd));
      expect(lastOpened?.options.permissions?.mode).toBe('read-only');
      expect(lastOpened?.options.env?.SIDERA_ROLE).toBe('reviewer');
      expect(host.getSession('seat:seats-run:reviewer')?.id).toBe('chat_rev_1');

      const busyPromise = managerSession.send('manager busy turn');
      await fakeRuntime.waitForBarrier('manager-busy-barrier');
      expect(managerSession.isBusy).toBe(true);

      const mailResult = await run.bus.sendMail({
        fromSeatId: 'reviewer',
        toSeatId: 'manager',
        act: 'done',
        subject: 'reviewer finished',
        body: 'reviewer done payload sentinel-42'
      });
      await waitFor(() => managerSession.state.queuedInputs.length === 1);
      const midBusyQueued = events.find((event) => event.kind === 'seat_turn_queued');
      expect(midBusyQueued?.payload).toMatchObject({
        seatId: 'manager',
        sessionId: 'chat_mgr_1'
      });
      expect(typeof midBusyQueued?.payload?.queuedInputId).toBe('string');

      fakeRuntime.releaseBarrier('manager-busy-barrier');
      const busyTurn = await busyPromise;
      expect(busyTurn.assistantText).toBe('manager busy reply');
      await waitFor(() => managerSession.state.turnCount === 3);
      expect(managerSession.state.queuedInputs).toHaveLength(0);
      const managerPrompts = fakeRuntime
        .getPrompts('fake-claude-1')
        .filter((prompt) => prompt.includes('# Wake for seat manager'));
      expect(managerPrompts).toHaveLength(1);
      expect(managerPrompts[0]).toContain('reviewer done payload sentinel-42');
      expect(
        fakeRuntime
          .getPrompts('fake-claude-1')
          .some((prompt) => prompt === 'manager first turn' || prompt.includes('manager first turn'))
      ).toBe(true);

      const inboxWithSettled = await run.bus.listInbox('manager', {
        includeSettled: true
      });
      const settledMail = inboxWithSettled.find(
        (message) => message.messageId === mailResult.message.messageId
      );
      expect(settledMail?.status).toBe('settled');
      expect(await run.bus.listInbox('manager')).toHaveLength(0);

      const openedBeforeIdleWake = fakeRuntime.getOpenedSessions().length;
      const idleMail = await run.bus.sendMail({
        fromSeatId: 'reviewer',
        toSeatId: 'manager',
        act: 'done',
        subject: 'idle wake',
        body: 'idle wake body sentinel-77'
      });
      await waitFor(() => managerSession.state.turnCount === 4);
      let settledIdle: { readonly status: string } | undefined;
      const settleDeadline = Date.now() + 3_000;
      while (Date.now() < settleDeadline) {
        const idleInbox = await run.bus.listInbox('manager', { includeSettled: true });
        const found = idleInbox.find(
          (message) => message.messageId === idleMail.message.messageId
        );
        if (found?.status === 'settled') {
          settledIdle = found;
          break;
        }
        await sleep(10);
      }
      expect(settledIdle?.status).toBe('settled');
      const openedAfterIdleWake = fakeRuntime.getOpenedSessions();
      expect(openedAfterIdleWake.length).toBeGreaterThan(openedBeforeIdleWake);
      const adoptedOpen = openedAfterIdleWake.at(-1)!;
      expect(adoptedOpen.options.instructions?.appendSystemPrompt).toContain(
        'You are seat manager'
      );
      expect(
        adoptedOpen.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        )
      ).toBe(true);
      expect(fakeRuntime.getPrompts(adoptedOpen.sessionId).at(-1)).toContain(
        'idle wake body sentinel-77'
      );

      await run.waitForIdle({ timeoutMs: 3_000 });
      await hub.dispose();
      await host.dispose();
    } finally {
      await workspace.dispose();
    }

    const noMountWorkspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-nomount-ws-'),
      runtime: createFakeRuntime({ turns: [{ replyText: 'should not run' }] }),
      handoff: false
    });
    try {
      const noMountHost = createL2ActorHost({ workspace: noMountWorkspace });
      await expect(
        noMountHost.runTurn({
          runId: 'fail-closed-run',
          seatId: 'seat-nomount',
          sessionKey: 'seat-nomount-key',
          cwd,
          runtimeId: 'claude',
          prompt: 'should not run',
          mcpServers: [
            { name: 'sidera_orchestration', transport: 'http', url: 'http://127.0.0.1:1/mcp' }
          ],
          effectivePermissions: { mode: 'read-only' }
        })
      ).rejects.toThrow(OrchestrationValidationError);
      await noMountHost.dispose();
    } finally {
      await noMountWorkspace.dispose();
    }

    const unregisteredWorkspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-unreg-ws-'),
      runtime: createFakeRuntime({ turns: [{ matchText: 'unregistered', replyText: 'bare' }] }),
      handoff: false
    });
    try {
      const unregisteredPlugin = createL3ActorMountPlugin();
      const unregisteredHost = createL2ActorHost({
        workspace: unregisteredWorkspace,
        mountPlugin: unregisteredPlugin
      });
      await expect(
        unregisteredHost.runTurn({
          runId: 'unregistered-run',
          seatId: 'seat-unreg',
          sessionKey: 'seat-unreg-key',
          cwd,
          runtimeId: 'claude',
          prompt: 'unregistered turn',
          appendSystemPrompt: 'L3 briefing',
          effectivePermissions: { mode: 'read-only' }
        })
      ).rejects.toThrow(OrchestrationValidationError);
      await unregisteredHost.dispose();
    } finally {
      await unregisteredWorkspace.dispose();
    }
  });
});

describe('step1b L3 worktree full branch lifecycle', () => {
  it('tracks baseCommit, guards slug escapes, inspects merge-base patches with untracked files, reattaches, merges --no-ff, and falls back after removal', async () => {
    const { repoDir, mainSha } = createGitRepoFixture();
    const worktreesRoot = makeTempDir('sdr-step1b-worktrees-root-');
    const manager = createWorkspaceManager({ worktreesRoot });

    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'bad-slug',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'feature/escape',
        baseBranch: 'main',
        worktreeSlug: '../escape'
      })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'bad-slug-2',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'feature/escape2',
        baseBranch: 'main',
        worktreeSlug: 'a/../../escape'
      })
    ).rejects.toThrow(OrchestrationValidationError);

    const lease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/demo',
      baseBranch: 'main',
      worktreeSlug: 'nested/feature-demo'
    });
    expect(lease).toMatchObject({
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/demo',
      baseBranch: 'main',
      baseCommit: mainSha,
      worktreeDir: path.resolve(worktreesRoot, 'nested/feature-demo'),
      cwd: path.resolve(worktreesRoot, 'nested/feature-demo')
    });
    expect(git(lease.cwd, ['branch', '--show-current']).trim()).toBe('feature/demo');

    const sharedReadOnlyLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'reviewer',
      isolation: 'worktree',
      access: 'read-only',
      branchName: 'feature/demo',
      baseBranch: 'main',
      reuseExistingBranch: true
    });
    expect(sharedReadOnlyLease.cwd).toBe(lease.cwd);
    expect(sharedReadOnlyLease.worktreeDir).toBe(lease.worktreeDir);
    expect(sharedReadOnlyLease.access).toBe('read-only');
    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'other-writer',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'feature/demo',
        baseBranch: 'main',
        reuseExistingBranch: true
      })
    ).rejects.toThrow(OrchestrationConflictError);

    writeFile(path.join(lease.cwd, 'committed.txt'), 'committed line\n');
    git(lease.cwd, ['add', 'committed.txt']);
    git(lease.cwd, ['commit', '-m', 'feature commit']);
    const featureHead = git(lease.cwd, ['rev-parse', 'HEAD']).trim();
    expect(featureHead).not.toBe(mainSha);
    writeFile(path.join(lease.cwd, 'base.txt'), 'base line modified\n');
    writeFile(path.join(lease.cwd, 'notes.txt'), 'line one\nline two\n');
    writeFile(path.join(lease.cwd, 'binary.bin'), Buffer.from([0, 1, 2, 3, 255, 0]));

    const summary = await manager.inspectWorkspacePatch(lease.leaseId);
    expect(summary).toMatchObject({
      leaseId: lease.leaseId,
      cwd: lease.cwd,
      branchName: 'feature/demo',
      baseBranch: 'main',
      baseCommit: mainSha,
      headCommit: featureHead,
      mergeBase: mainSha,
      patchTruncated: false
    });
    const changedByPath = new Map(
      summary.diffStat.changedFiles.map((file) => [file.path, file])
    );
    expect(changedByPath.get('committed.txt')).toMatchObject({
      status: 'added',
      additions: 1,
      deletions: 0
    });
    expect(changedByPath.get('base.txt')).toMatchObject({
      status: 'modified',
      additions: 1,
      deletions: 1
    });
    expect(changedByPath.get('notes.txt')).toMatchObject({
      status: 'untracked',
      additions: 2,
      deletions: 0
    });
    expect(changedByPath.get('binary.bin')).toMatchObject({
      status: 'untracked',
      additions: 0,
      deletions: 0
    });
    expect(summary.diffStat.totalAdditions).toBe(4);
    expect(summary.diffStat.totalDeletions).toBe(1);
    expect(summary.diffStat.clean).toBe(false);
    expect(summary.patch).toContain('diff --git a/committed.txt b/committed.txt');
    expect(summary.patch).toContain('+committed line');
    expect(summary.patch).toContain('-base line');
    expect(summary.patch).toContain('+base line modified');
    expect(summary.patch).toContain('diff --git a/notes.txt b/notes.txt');
    expect(summary.patch).toContain('+line one');
    expect(summary.patch).toContain('+line two');
    expect(summary.patch).toContain('Binary file not shown');

    const withoutCommitted = await manager.inspectWorkspacePatch(lease.leaseId, {
      includeCommittedBranchChanges: false,
      maxBytes: 1024
    });
    expect(withoutCommitted.mergeBase).toBeNull();
    expect(withoutCommitted.diffStat.changedFiles.some((file) => file.path === 'committed.txt')).toBe(
      false
    );
    expect(withoutCommitted.diffStat.changedFiles.some((file) => file.path === 'notes.txt')).toBe(
      true
    );

    fs.rmSync(lease.worktreeDir!, { recursive: true, force: true });
    const reattached = await manager.reattachWorkspace(lease.leaseId);
    expect(reattached.recreated).toBe(true);
    expect(reattached.lease.status).toBe('active');
    expect(reattached.lease.worktreeFate).toBeUndefined();
    expect(reattached.lease.releasedAt).toBeUndefined();
    expect(fs.existsSync(path.join(lease.cwd, 'committed.txt'))).toBe(true);
    expect(git(lease.cwd, ['rev-parse', '--is-inside-work-tree']).trim()).toBe('true');
    expect(git(lease.cwd, ['branch', '--show-current']).trim()).toBe('feature/demo');
    expect(git(lease.cwd, ['rev-parse', 'HEAD']).trim()).toBe(featureHead);

    const reattachAgain = await manager.reattachWorkspace(lease.leaseId);
    expect(reattachAgain.recreated).toBe(false);

    writeFile(path.join(lease.cwd, 'dirty-untracked.txt'), 'dirty\n');
    await expect(manager.mergeWorkspaceBranch(lease.leaseId)).rejects.toThrow(
      /Worktree has uncommitted changes/
    );
    fs.rmSync(path.join(lease.cwd, 'dirty-untracked.txt'), { force: true });

    writeFile(path.join(repoDir, 'main-dirty.txt'), 'main dirty\n');
    await expect(manager.mergeWorkspaceBranch(lease.leaseId)).rejects.toThrow(
      /Base workspace has uncommitted changes/
    );
    fs.rmSync(path.join(repoDir, 'main-dirty.txt'), { force: true });

    await manager.releaseWorkspace(sharedReadOnlyLease.leaseId, { removeWorktree: false });

    const merged = await manager.mergeWorkspaceBranch(lease.leaseId, {
      targetBranch: 'main',
      commitMessage: 'Merge feature demo',
      authorName: 'Step1B Tester',
      authorEmail: 'step1b-test@example.test'
    });
    expect(merged).toMatchObject({
      leaseId: lease.leaseId,
      branchName: 'feature/demo',
      targetBranch: 'main',
      merged: true
    });
    expect(merged.mergeCommit).toBe(git(repoDir, ['rev-parse', 'HEAD']).trim());
    const mergeParents = git(repoDir, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(' ');
    expect(mergeParents).toHaveLength(3);
    expect(fs.existsSync(path.join(repoDir, 'committed.txt'))).toBe(true);
    expect(git(repoDir, ['branch', '--show-current']).trim()).toBe('main');

    await manager.releaseWorkspace(lease.leaseId, { removeWorktree: true, force: true });
    expect(fs.existsSync(lease.cwd)).toBe(false);
    const fallbackSummary = await manager.inspectWorkspacePatch(lease.leaseId);
    expect(fallbackSummary.cwd).toBeNull();
    expect(fallbackSummary.branchName).toBe('feature/demo');
    expect(fallbackSummary.baseCommit).toBe(mainSha);
    expect(fallbackSummary.headCommit).toBe(featureHead);
    expect(fallbackSummary.mergeBase).toBe(mainSha);
    const fallbackFiles = new Set(fallbackSummary.diffStat.changedFiles.map((file) => file.path));
    expect(fallbackFiles.has('committed.txt')).toBe(true);
    expect(fallbackFiles.has('notes.txt')).toBe(false);
    expect(fallbackSummary.patch).toContain('diff --git a/committed.txt b/committed.txt');
    expect(fallbackSummary.patch).toContain('+committed line');

    // Existing branch without a worktree directory + reuseExistingBranch.
    git(repoDir, ['branch', 'legacy/existing', 'main']);
    const existingLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'existing-checkout',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'legacy/existing',
      baseBranch: 'main',
      reuseExistingBranch: true
    });
    expect(git(existingLease.cwd, ['branch', '--show-current']).trim()).toBe('legacy/existing');
    expect(existingLease.baseCommit).toBe(git(repoDir, ['rev-parse', 'main']).trim());
    await manager.releaseWorkspace(existingLease.leaseId, { removeWorktree: true, force: true });

    // Conflict merge aborts cleanly and leaves baseDir untouched.
    const conflictLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'conflict-coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/conflict',
      baseBranch: 'main',
      worktreeSlug: 'conflict-worktree'
    });
    writeFile(path.join(repoDir, 'base.txt'), 'main conflicting version\n');
    git(repoDir, ['add', 'base.txt']);
    git(repoDir, ['commit', '-m', 'main conflict change']);
    writeFile(path.join(conflictLease.cwd, 'base.txt'), 'feature conflicting version\n');
    git(conflictLease.cwd, ['add', 'base.txt']);
    git(conflictLease.cwd, ['commit', '-m', 'feature conflict change']);
    await expect(
      manager.mergeWorkspaceBranch(conflictLease.leaseId)
    ).rejects.toThrow(OrchestrationWorktreeError);
    expect(git(repoDir, ['status', '--porcelain', '-uall']).trim()).toBe('');
    expect(fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, 'base.txt'), 'utf8')).toBe(
      'main conflicting version\n'
    );
    await manager.releaseWorkspace(conflictLease.leaseId, { removeWorktree: true, force: true });
  });
});

describe('step1b L3 quiet wake window, TTL hold, flushSeatWake, and prompt formatter', () => {
  it('coalesces a burst within wakeQuietWindowMs into one formatter-driven wake', async () => {
    const managerRequests: string[] = [];
    const formatterContexts: Array<{
      readonly inboxCount: number;
      readonly wakeBatch: readonly { readonly count?: number }[];
      readonly defaultPrompt: string;
    }> = [];
    const realHost = createFakeActorHost({
      handlers: {
        manager: (request) => {
          managerRequests.push(request.prompt);
          return { outcome: 'completed', assistantText: 'manager done' };
        }
      }
    });
    const quietHub = createOrchestrationHub({
      dataDir: makeTempDir('sdr-step1b-quiet-hub2-'),
      actorHost: realHost,
      formatSeatWakePrompt: (context) => {
        formatterContexts.push({
          inboxCount: context.inboxMessages.length,
          wakeBatch: context.wakeBatch,
          defaultPrompt: context.defaultPrompt.prompt
        });
        return [
          '<sidera_dispatch_wakeup>',
          ...context.inboxMessages.map(
            (message) => `${message.fromSeatId}:${message.subject}:${message.body}`
          ),
          '</sidera_dispatch_wakeup>'
        ].join('\n');
      }
    });
    const run = await quietHub.createRun({
      runId: 'quiet-run',
      objective: 'Coalesce quiet burst'
    });
    await run.seats.registerSeat({
      seatId: 'manager',
      name: 'Manager',
      runtimeId: 'claude',
      wakeQuietWindowMs: 80
    });
    await run.start();

    const burstStart = Date.now();
    await run.bus.sendMail({
      fromSeatId: 'worker-a',
      toSeatId: 'manager',
      act: 'done',
      subject: 'done-a',
      body: 'burst-a'
    });
    await run.bus.sendMail({
      fromSeatId: 'worker-b',
      toSeatId: 'manager',
      act: 'done',
      subject: 'done-b',
      body: 'burst-b'
    });
    await run.bus.sendMail({
      fromSeatId: 'worker-c',
      toSeatId: 'manager',
      act: 'done',
      subject: 'done-c',
      body: 'burst-c'
    });
    expect(Date.now() - burstStart).toBeLessThan(80);
    await run.waitForIdle({ timeoutMs: 3_000 });

    expect(managerRequests).toHaveLength(1);
    expect(formatterContexts).toHaveLength(1);
    expect(formatterContexts[0]?.inboxCount).toBe(3);
    expect(formatterContexts[0]?.wakeBatch).toHaveLength(1);
    expect(formatterContexts[0]?.wakeBatch[0]?.count).toBe(3);
    expect(formatterContexts[0]?.defaultPrompt).toContain('# Wake for seat manager');
    const prompt = managerRequests[0]!;
    expect(prompt).toContain('<sidera_dispatch_wakeup>');
    expect(prompt).toContain('worker-a:done-a:burst-a');
    expect(prompt).toContain('worker-b:done-b:burst-b');
    expect(prompt).toContain('worker-c:done-c:burst-c');
    expect(await run.bus.listInbox('manager')).toHaveLength(0);
    await quietHub.dispose();
    await realHost.dispose();

    const flushRequests: string[] = [];
    const flushHub = createOrchestrationHub({
      dataDir: makeTempDir('sdr-step1b-flush-hub-'),
      actorHost: createFakeActorHost({
        handlers: {
          manager: (request) => {
            flushRequests.push(request.prompt);
            return { outcome: 'completed', assistantText: 'flushed' };
          }
        }
      })
    });
    const flushRun = await flushHub.createRun({
      runId: 'flush-quiet-run',
      objective: 'Flush quiet timer'
    });
    await flushRun.seats.registerSeat({
      seatId: 'manager',
      name: 'Manager',
      runtimeId: 'claude',
      wakeQuietWindowMs: 5_000
    });
    await flushRun.start();
    await flushRun.bus.sendMail({
      fromSeatId: 'worker-a',
      toSeatId: 'manager',
      act: 'done',
      subject: 'flush me',
      body: 'flush-body'
    });
    const flushed = await flushRun.flushSeatWake('manager');
    expect(flushed?.outcome).toBe('completed');
    expect(flushRequests).toHaveLength(1);
    expect(flushRequests[0]).toContain('flush-body');
    await flushHub.dispose();
  });

  it('auto-releases TTL holds, emits seat_hold_expired, and flushes holds with releaseHold', async () => {
    let managerCalls = 0;
    const managerPrompts: string[] = [];
    const actorHost = createFakeActorHost({
      handlers: {
        manager: (request) => {
          managerCalls += 1;
          managerPrompts.push(request.prompt);
          return { outcome: 'completed', assistantText: `manager ${managerCalls}` };
        }
      }
    });
    const hub = createOrchestrationHub({
      dataDir: makeTempDir('sdr-step1b-hold-hub-'),
      actorHost
    });
    const events: OrchestrationEvent[] = [];
    const run = await hub.createRun({
      runId: 'hold-run',
      objective: 'TTL hold and flush'
    });
    run.events((event) => events.push(event));
    await run.seats.registerSeat({
      seatId: 'manager',
      name: 'Manager',
      runtimeId: 'claude'
    });
    await run.start();

    const held = await run.seats.setHold('manager', true, {
      ttlMs: 90,
      reason: 'user_typing'
    });
    expect(held.onHold).toBe(true);
    expect(held.holdReason).toBe('user_typing');
    expect(held.holdExpiresAt).toBeTruthy();

    await run.bus.sendMail({
      fromSeatId: 'worker-a',
      toSeatId: 'manager',
      act: 'done',
      subject: 'held-a',
      body: 'held-body-a'
    });
    await run.bus.sendMail({
      fromSeatId: 'worker-b',
      toSeatId: 'manager',
      act: 'done',
      subject: 'held-b',
      body: 'held-body-b'
    });
    await sleep(25);
    expect(managerCalls).toBe(0);
    expect((await run.seats.getSeat('manager'))?.onHold).toBe(true);

    await waitFor(() => managerCalls === 1, 3_000);
    const afterExpiry = await run.seats.getSeat('manager');
    expect(afterExpiry?.onHold).toBe(false);
    expect(afterExpiry?.holdReason).toBeUndefined();
    expect(afterExpiry?.holdExpiresAt).toBeUndefined();
    const expiredEvent = events.find((event) => event.kind === 'seat_hold_expired');
    expect(expiredEvent?.payload).toMatchObject({
      seatId: 'manager',
      reason: 'user_typing'
    });
    expect(managerPrompts).toHaveLength(1);
    expect(managerPrompts[0]).toContain('held-body-a');
    expect(managerPrompts[0]).toContain('held-body-b');
    expect(await run.bus.listInbox('manager')).toHaveLength(0);
    await run.waitForIdle({ timeoutMs: 2_000 });

    await run.seats.setHold('manager', true, { ttlMs: 5_000, reason: 'manual_hold' });
    await run.bus.sendMail({
      fromSeatId: 'worker-c',
      toSeatId: 'manager',
      act: 'done',
      subject: 'manual-held',
      body: 'manual-held-body'
    });
    const withoutRelease = await run.flushSeatWake('manager');
    expect(withoutRelease).toBeNull();
    expect(managerCalls).toBe(1);
    expect((await run.seats.getSeat('manager'))?.onHold).toBe(true);

    const flushed = await run.flushSeatWake('manager', { releaseHold: true });
    expect(flushed?.outcome).toBe('completed');
    expect(managerCalls).toBe(2);
    expect(managerPrompts[1]).toContain('manual-held-body');
    const afterFlush = await run.seats.getSeat('manager');
    expect(afterFlush?.onHold).toBe(false);
    expect(afterFlush?.holdReason).toBeUndefined();
    expect(afterFlush?.holdExpiresAt).toBeUndefined();
    expect(events.some((event) => event.kind === 'seat_turn_completed')).toBe(true);

    await hub.dispose();
  });
});

describe('step1b R2 repair regressions (B02 + CR-01..05)', () => {
  it('rejects an unregistered mountPlugin before openSession or prompt delivery with zero runtime side effects (B02)', async () => {
    const cwd = makeTempDir('sdr-step1b-r2-b02-cwd-');
    const cases: Array<{
      readonly label: string;
      readonly registeredPlugins: readonly AgentPlugin[];
      readonly makeHostPlugin: () => ReturnType<typeof createL3ActorMountPlugin>;
      readonly override: Record<string, unknown>;
    }> = [
      {
        label: 'permissions only, no plugin registered',
        registeredPlugins: [],
        makeHostPlugin: () => createL3ActorMountPlugin(),
        override: { effectivePermissions: { mode: 'read-only' } }
      },
      {
        label: 'mcp only, no plugin registered',
        registeredPlugins: [],
        makeHostPlugin: () => createL3ActorMountPlugin(),
        override: {
          mcpServers: [
            {
              name: 'sidera_orchestration',
              transport: 'http',
              url: 'http://127.0.0.1:1/mcp'
            }
          ]
        }
      },
      {
        label: 'different mountPlugin instance registered',
        registeredPlugins: [createL3ActorMountPlugin()],
        makeHostPlugin: () => createL3ActorMountPlugin(),
        override: { effectivePermissions: { mode: 'read-only' } }
      }
    ];

    for (const testCase of cases) {
      const runtime = createFakeRuntime({
        turns: [{ matchText: 'should not run', replyText: 'unexpected response' }]
      });
      const workspace = createAgentWorkspace({
        dataDir: makeTempDir('sdr-step1b-r2-b02-ws-'),
        runtime,
        plugins: testCase.registeredPlugins,
        handoff: false
      });
      const host = createL2ActorHost({
        workspace,
        mountPlugin: testCase.makeHostPlugin()
      });
      try {
        await expect(
          host.runTurn({
            runId: 'b02-run',
            seatId: 'seat-b02',
            sessionKey: `seat-b02-${testCase.label}`,
            cwd,
            runtimeId: 'claude',
            prompt: 'should not run b02',
            ...testCase.override
          })
        ).rejects.toThrow(OrchestrationValidationError);
        expect(runtime.getOpenedSessions()).toHaveLength(0);
        expect(runtime.getPrompts()).toHaveLength(0);
        expect(runtime.getActiveSessionCount()).toBe(0);
      } finally {
        await host.dispose();
        await workspace.dispose();
      }
    }
  });

  it('queues during the pre-first-mount busy window and applies the queued override on first mount (CR-01)', async () => {
    const cwd = makeTempDir('sdr-step1b-r2-first-busy-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first busy mount prompt', replyText: 'first mount reply' },
        { matchText: 'queued before first mount', replyText: 'queued first mount reply' }
      ]
    });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const slowRuntime = withProbeGate(fakeRuntime, probeGate);
    const mountPlugin = createL3ActorMountPlugin();
    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-r2-first-busy-ws-'),
      runtime: slowRuntime,
      plugins: [mountPlugin],
      handoff: false
    });
    try {
      const session = await workspace.openSession({
        sessionId: 'chat_first_busy',
        cwd,
        runtimeId: 'claude'
      });
      const host = createL2ActorHost({ workspace, mountPlugin });
      const hub = createOrchestrationHub({
        dataDir: makeTempDir('sdr-step1b-r2-first-busy-hub-'),
        actorHost: host
      });
      const run = await hub.createRun({
        runId: 'first-busy-run',
        objective: 'Queue during pre-first-mount busy window'
      });
      await run.seats.registerSeat({
        seatId: 'busy-first',
        name: 'Busy First',
        runtimeId: 'claude',
        boundSessionId: 'chat_first_busy',
        wakeDeliveryMode: 'enqueue_if_busy',
        env: { SIDERA_ROLE: 'queued-first' },
        permissions: { mode: 'read-only' }
      });
      await run.start();

      const firstSendPromise = session.send('first busy mount prompt');
      await waitFor(() => session.isBusy);
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(0);

      const queuedResult = await run.wakeSeat('busy-first', {
        prompt: 'queued before first mount'
      });
      expect(queuedResult).toMatchObject({
        outcome: 'queued',
        sessionId: 'chat_first_busy'
      });
      expect(typeof queuedResult?.queuedInputId).toBe('string');
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(0);

      releaseProbe();
      const firstTurn = await firstSendPromise;
      expect(firstTurn.outcome).toBe('completed');
      await waitFor(() => session.state.turnCount === 2);
      expect(session.state.queuedInputs).toHaveLength(0);
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(1);
      const opened = fakeRuntime.getOpenedSessions()[0]!;
      expect(opened.options.env?.SIDERA_ROLE).toBe('queued-first');
      expect(opened.options.permissions?.mode).toBe('read-only');
      expect(
        opened.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        )
      ).toBe(true);
      expect(opened.options.instructions?.appendSystemPrompt).toContain(
        'You are seat busy-first'
      );
      expect(fakeRuntime.getPrompts(opened.sessionId)).toEqual([
        'first busy mount prompt',
        'queued before first mount'
      ]);
      await hub.dispose();
    } finally {
      await workspace.dispose();
    }
  });

  it('falls back to queued when send races with turn_active and mounts the queued override on drain (CR-01)', async () => {
    const cwd = makeTempDir('sdr-step1b-r2-race-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'queued after race', replyText: 'race drain reply' }]
    });
    const mountPlugin = createL3ActorMountPlugin();
    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-r2-race-ws-'),
      runtime: fakeRuntime,
      plugins: [mountPlugin],
      handoff: false
    });
    try {
      const session = await workspace.openSession({
        sessionId: 'chat_race_session',
        cwd,
        runtimeId: 'claude'
      });
      const host = createL2ActorHost({ workspace, mountPlugin });
      let throwBusyOnce = true;
      const originalSend = session.send.bind(session);
      (session as unknown as { send: AgentSession['send'] }).send = async (input, options) => {
        if (throwBusyOnce) {
          throwBusyOnce = false;
          throw new AgentError('turn_active', 'simulated concurrent turn_active race');
        }
        return originalSend(input, options);
      };

      const result = await host.runTurn({
        runId: 'race-run',
        seatId: 'race-seat',
        sessionKey: 'seat:race-run:race-seat',
        sessionId: 'chat_race_session',
        cwd,
        runtimeId: 'claude',
        prompt: 'queued after race',
        appendSystemPrompt: 'Race seat briefing',
        mcpServers: [
          {
            name: 'sidera_orchestration',
            transport: 'http',
            url: 'http://127.0.0.1:45678/mcp'
          }
        ],
        effectivePermissions: { mode: 'read-only' },
        env: { SIDERA_ROLE: 'race-reviewer' },
        deliveryMode: 'enqueue_if_busy'
      });
      expect(result).toMatchObject({
        outcome: 'queued',
        sessionId: 'chat_race_session'
      });
      expect(typeof result.queuedInputId).toBe('string');

      await waitFor(() => session.state.turnCount === 1);
      expect(session.state.queuedInputs).toHaveLength(0);
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(1);
      const opened = fakeRuntime.getOpenedSessions()[0]!;
      expect(opened.options.env?.SIDERA_ROLE).toBe('race-reviewer');
      expect(opened.options.permissions?.mode).toBe('read-only');
      expect(opened.options.instructions?.appendSystemPrompt).toContain('Race seat briefing');
      expect(
        opened.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        )
      ).toBe(true);
      expect(fakeRuntime.getPrompts(opened.sessionId)).toEqual(['queued after race']);

      (session as unknown as { send: AgentSession['send'] }).send = originalSend;
      await host.dispose();
    } finally {
      await workspace.dispose();
    }
  });

  it('re-remounts a bound reviewer session after external L4 reconfiguration to restore overrides (CR-02)', async () => {
    const cwd = makeTempDir('sdr-step1b-r2-cr02-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'reviewer l3 first', replyText: 'l3 first reply' },
        { matchText: 'direct l4 user chat', replyText: 'l4 direct reply' },
        { matchText: 'reviewer l3 second', replyText: 'l3 second reply' }
      ]
    });
    const mountPlugin = createL3ActorMountPlugin();
    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-r2-cr02-ws-'),
      runtime: fakeRuntime,
      plugins: [mountPlugin],
      handoff: false
    });
    try {
      const reviewerSession = await workspace.openSession({
        sessionId: 'chat_rev_1',
        cwd,
        runtimeId: 'claude'
      });
      const host = createL2ActorHost({ workspace, mountPlugin });
      const hub = createOrchestrationHub({
        dataDir: makeTempDir('sdr-step1b-r2-cr02-hub-'),
        actorHost: host
      });
      const run = await hub.createRun({
        runId: 'cr02-run',
        objective: 'Restore overrides after external L4 remount'
      });
      await run.seats.registerSeat({
        seatId: 'reviewer',
        name: 'Reviewer',
        runtimeId: 'claude',
        boundSessionId: 'chat_rev_1',
        permissions: { mode: 'read-only' },
        env: { SIDERA_ROLE: 'reviewer' }
      });
      await run.start();

      const first = await run.wakeSeat('reviewer', { prompt: 'reviewer l3 first' });
      expect(first).toMatchObject({ outcome: 'completed', sessionId: 'chat_rev_1' });
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(1);
      expect(fakeRuntime.getLastOpenedSession('claude')?.options.permissions?.mode).toBe(
        'read-only'
      );

      await reviewerSession.updateSettings({ effort: 'high' });
      const direct = await reviewerSession.send('direct l4 user chat');
      expect(direct.assistantText).toBe('l4 direct reply');
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(2);
      const directOpened = fakeRuntime.getLastOpenedSession('claude')!;
      expect(directOpened.options.env?.SIDERA_ROLE).toBeUndefined();
      expect(directOpened.options.permissions?.mode).not.toBe('read-only');
      expect(
        directOpened.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        ) ?? false
      ).toBe(false);

      const second = await run.wakeSeat('reviewer', { prompt: 'reviewer l3 second' });
      expect(second).toMatchObject({ outcome: 'completed', sessionId: 'chat_rev_1' });
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(3);
      const remounted = fakeRuntime.getLastOpenedSession('claude')!;
      expect(remounted.options.permissions?.mode).toBe('read-only');
      expect(remounted.options.env?.SIDERA_ROLE).toBe('reviewer');
      expect(
        remounted.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        )
      ).toBe(true);
      expect(remounted.options.instructions?.appendSystemPrompt).toContain(
        'You are seat reviewer'
      );
      expect(fakeRuntime.getPrompts(remounted.sessionId)).toEqual(['reviewer l3 second']);

      await hub.dispose();
      await host.dispose();
    } finally {
      await workspace.dispose();
    }
  });

  it('enforces full-access exclusion across reused worktree leases and protects shared dirs on release (CR-03)', async () => {
    const { repoDir } = createGitRepoFixture();
    const worktreesRoot = makeTempDir('sdr-step1b-r2-cr03-worktrees-');
    const manager = createWorkspaceManager({ worktreesRoot });

    const reviewerLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'reviewer',
      isolation: 'worktree',
      access: 'read-only',
      branchName: 'feature/shared-lock',
      baseBranch: 'main'
    });
    const coderLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder-1',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/shared-lock',
      baseBranch: 'main',
      reuseExistingBranch: true
    });
    expect(coderLease.cwd).toBe(reviewerLease.cwd);
    expect(coderLease.worktreeDir).toBe(reviewerLease.worktreeDir);

    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'coder-2',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'feature/shared-lock',
        baseBranch: 'main',
        reuseExistingBranch: true
      })
    ).rejects.toThrow(OrchestrationConflictError);

    const releasedReviewer = await manager.releaseWorkspace(reviewerLease.leaseId);
    expect(releasedReviewer.status).toBe('released');
    expect(releasedReviewer.worktreeFate).toBe('kept');
    expect(fs.existsSync(reviewerLease.worktreeDir!)).toBe(true);
    expect(git(reviewerLease.cwd, ['branch', '--show-current']).trim()).toBe(
      'feature/shared-lock'
    );

    const releasedCoder = await manager.releaseWorkspace(coderLease.leaseId, {
      removeWorktree: true,
      force: true
    });
    expect(releasedCoder.worktreeFate).toBe('removed');
    expect(fs.existsSync(coderLease.cwd)).toBe(false);
  });

  it('rejects reattach before rmSync when a nested worktree parent becomes a symlink and detects dangling symlinks (CR-04)', async () => {
    const { repoDir } = createGitRepoFixture();
    const worktreesRoot = makeTempDir('sdr-step1b-r2-cr04-worktrees-');
    const outsideDir = makeTempDir('sdr-step1b-r2-cr04-outside-');
    const manager = createWorkspaceManager({ worktreesRoot });

    const lease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/symlink-guard',
      baseBranch: 'main',
      worktreeSlug: 'nested/feature-demo'
    });
    writeFile(path.join(outsideDir, 'victim.txt'), 'must survive\n');
    writeFile(path.join(outsideDir, 'feature-demo', 'victim.txt'), 'must survive nested\n');

    const nestedParent = path.join(worktreesRoot, 'nested');
    fs.rmSync(nestedParent, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, nestedParent);

    await expect(manager.reattachWorkspace(lease.leaseId)).rejects.toThrow(
      OrchestrationValidationError
    );
    expect(fs.existsSync(path.join(outsideDir, 'victim.txt'))).toBe(true);
    expect(fs.readFileSync(path.join(outsideDir, 'victim.txt'), 'utf8')).toBe('must survive\n');
    expect(fs.readFileSync(path.join(outsideDir, 'feature-demo', 'victim.txt'), 'utf8')).toBe(
      'must survive nested\n'
    );

    const danglingLink = path.join(worktreesRoot, 'dangling-slot');
    fs.symlinkSync(path.join(worktreesRoot, 'does-not-exist'), danglingLink);
    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'dangling-coder',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'feature/dangling',
        baseBranch: 'main',
        worktreeSlug: 'dangling-slot'
      })
    ).rejects.toThrow(OrchestrationConflictError);
  });

  it('clears holdReason and holdExpiresAt when updateSeat turns onHold off (CR-05)', async () => {
    const seats = createSeatManager();
    await seats.registerSeat({ seatId: 'held-seat', name: 'Held Seat', runtimeId: 'claude' });
    const held = await seats.setHold('held-seat', true, {
      ttlMs: 5_000,
      reason: 'user_typing'
    });
    expect(held.holdReason).toBe('user_typing');
    expect(held.holdExpiresAt).toBeTruthy();

    const updated = await seats.updateSeat('held-seat', { onHold: false });
    expect(updated.onHold).toBe(false);
    expect(updated.holdReason).toBeUndefined();
    expect(updated.holdExpiresAt).toBeUndefined();
    expect('holdReason' in updated).toBe(false);
    expect('holdExpiresAt' in updated).toBe(false);

    const reheld = await seats.updateSeat('held-seat', {
      onHold: true,
      holdReason: 'manual',
      holdExpiresAt: new Date(Date.now() + 10_000).toISOString()
    });
    expect(reheld.onHold).toBe(true);
    expect(reheld.holdReason).toBe('manual');
    expect(reheld.holdExpiresAt).toBeTruthy();
  });
});

describe('step1b R3 CR-06 queued override isolation', () => {
  it('does not leak a stale L3 queued override into post-hub L4 remounts for an already mounted bound session', async () => {
    const cwd = makeTempDir('sdr-step1b-r3-cr06-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'first l4 chat', replyText: 'first l4 reply' },
        {
          matchText: 'busy l4 turn',
          replyText: 'busy l4 reply',
          barrierId: 'cr06-busy-barrier'
        },
        { matchText: 'l3 queued wake while busy', replyText: 'queued l3 reply' },
        { matchText: 'post-hub plain l4 chat', replyText: 'plain l4 reply' }
      ]
    });
    const mountPlugin = createL3ActorMountPlugin();
    const workspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-r3-cr06-ws-'),
      runtime: fakeRuntime,
      plugins: [mountPlugin],
      handoff: false
    });
    try {
      const managerSession = await workspace.openSession({
        sessionId: 'chat_mgr_1',
        cwd,
        runtimeId: 'claude'
      });
      const first = await managerSession.send('first l4 chat');
      expect(first.assistantText).toBe('first l4 reply');
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(1);

      const actorHost = createL2ActorHost({ workspace, mountPlugin });
      const hub = createOrchestrationHub({
        dataDir: makeTempDir('sdr-step1b-r3-cr06-hub-'),
        actorHost
      });
      const run = await hub.createRun({
        runId: 'cr06-run',
        objective: 'Prevent stale queued override leak after hub dispose'
      });
      await run.seats.registerSeat({
        seatId: 'manager',
        name: 'Manager',
        runtimeId: 'claude',
        boundSessionId: 'chat_mgr_1',
        wakeDeliveryMode: 'enqueue_if_busy',
        env: { SIDERA_ROLE: 'manager-l3' },
        permissions: { mode: 'read-only' }
      });
      await run.start();

      const busyPromise = managerSession.send('busy l4 turn');
      await fakeRuntime.waitForBarrier('cr06-busy-barrier');
      expect(managerSession.isBusy).toBe(true);

      const queuedWake = await run.wakeSeat('manager', {
        prompt: 'l3 queued wake while busy'
      });
      expect(queuedWake).toMatchObject({
        outcome: 'queued',
        sessionId: 'chat_mgr_1'
      });
      expect(typeof queuedWake?.queuedInputId).toBe('string');

      fakeRuntime.releaseBarrier('cr06-busy-barrier');
      const busyTurn = await busyPromise;
      expect(busyTurn.assistantText).toBe('busy l4 reply');
      await waitFor(() => managerSession.state.turnCount === 3);
      expect(managerSession.state.queuedInputs).toHaveLength(0);

      await hub.dispose();
      await actorHost.dispose();

      await managerSession.updateSettings({ effort: 'high' });
      const postHub = await managerSession.send('post-hub plain l4 chat');
      expect(postHub.assistantText).toBe('plain l4 reply');
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(2);
      const latestOpened = fakeRuntime.getOpenedSessions().at(-1)!;
      expect(
        latestOpened.options.mcp?.servers?.some(
          (server) => server.name === 'sidera_orchestration'
        ) ?? false
      ).toBe(false);
      expect(latestOpened.options.instructions?.appendSystemPrompt ?? '').not.toContain(
        'You are seat manager'
      );
      expect(latestOpened.options.env?.SIDERA_ROLE).toBeUndefined();
      expect(latestOpened.options.env ?? {}).toEqual({});
      expect(latestOpened.options.permissions?.mode).not.toBe('read-only');
    } finally {
      await workspace.dispose();
    }
  });
});

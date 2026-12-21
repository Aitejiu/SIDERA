import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OrchestrationConflictError,
  OrchestrationLeaseFencedError,
  OrchestrationValidationError,
  OrchestrationWorktreeError,
  createTaskBoard,
  createWorkspaceManager
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

describe('L3-A task board primitive', () => {
  it('validates the task DAG, enforces revision CAS, and unlocks dependents on completion', async () => {
    const board = createTaskBoard();
    expect(await board.evaluateConvergence()).toBe('empty');

    const t1 = await board.createTask({ taskId: 't1', title: 'T1', spec: 'First' });
    expect(t1).toMatchObject({ status: 'ready', revision: 1, deps: [], requiresReview: false });
    const t2 = await board.createTask({
      taskId: 't2',
      title: 'T2',
      spec: 'Second',
      deps: ['t1']
    });
    expect(t2.status).toBe('pending');
    const t3 = await board.createTask({
      taskId: 't3',
      title: 'T3',
      spec: 'Third',
      deps: ['t2']
    });
    expect(t3.status).toBe('pending');
    expect(await board.evaluateConvergence()).toBe('active');

    await expect(
      board.createTask({ taskId: 'self', title: 'Self', spec: 'x', deps: ['self'] })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      board.createTask({ taskId: 'missing', title: 'Missing', spec: 'x', deps: ['nope'] })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      board.updateTask('t1', { deps: ['t3'] }, { expectedRevision: 1 })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      board.createTask({ taskId: 't1', title: 'Dup', spec: 'Dup' })
    ).rejects.toThrow(OrchestrationConflictError);

    await expect(
      board.updateTask('t1', { title: 'Wrong rev' }, { expectedRevision: 99 })
    ).rejects.toThrow(OrchestrationConflictError);
    const t1Updated = await board.updateTask(
      't1',
      { title: 'T1 done', status: 'completed' },
      { expectedRevision: 1 }
    );
    expect(t1Updated.status).toBe('completed');
    expect(t1Updated.revision).toBe(2);
    expect((await board.getTask('t2'))?.status).toBe('ready');
    expect((await board.getTask('t2'))?.revision).toBe(2);

    await board.updateTask('t2', { status: 'completed' }, { expectedRevision: 2 });
    expect((await board.getTask('t3'))?.status).toBe('ready');
    await board.updateTask('t3', { status: 'completed' }, { expectedRevision: 2 });
    expect(await board.evaluateConvergence()).toBe('all_done');
  });

  it('fences stale lease epochs, enforces review, and opens the 3-strike circuit breaker', async () => {
    const board = createTaskBoard();
    await board.createTask({
      taskId: 'review-task',
      title: 'Review',
      spec: 'Needs review',
      requiresReview: true
    });
    const lease1 = await board.claimTask({ taskId: 'review-task', seatId: 'coder' });
    expect(lease1).toMatchObject({
      leaseEpoch: 1,
      attemptNumber: 1,
      status: 'active',
      liveness: 'active'
    });
    expect((await board.getTask('review-task'))?.status).toBe('in_progress');
    await expect(
      board.reportDispatch({
        dispatchId: lease1.dispatchId,
        leaseEpoch: 99,
        outcome: 'completed',
        summary: 'Stale epoch'
      })
    ).rejects.toThrow(OrchestrationLeaseFencedError);
    expect((await board.getTask('review-task'))?.status).toBe('in_progress');

    await board.reportDispatch({
      dispatchId: lease1.dispatchId,
      leaseEpoch: 1,
      outcome: 'completed',
      summary: 'Implemented',
      artifacts: ['src/a.ts']
    });
    expect((await board.getTask('review-task'))?.status).toBe('in_review');
    const rejected = await board.rejectTaskReview('review-task', {
      reviewerSeatId: 'reviewer',
      summary: 'Needs work'
    });
    expect(rejected.status).toBe('ready');
    const lease2 = await board.claimTask({ taskId: 'review-task', seatId: 'coder' });
    expect(lease2.leaseEpoch).toBe(2);
    await board.fenceDispatch(lease2.dispatchId, 'worker lost');
    const fenced = await board.getDispatch(lease2.dispatchId);
    expect(fenced?.status).toBe('fenced');
    expect(fenced?.liveness).toBe('fenced_unverified');
    expect((await board.getTask('review-task'))?.status).toBe('ready');
    const revisionAfterFence = (await board.getTask('review-task'))!.revision;
    await expect(
      board.reportDispatch({
        dispatchId: lease2.dispatchId,
        leaseEpoch: 2,
        outcome: 'completed',
        summary: 'Late result'
      })
    ).rejects.toThrow(OrchestrationLeaseFencedError);
    expect((await board.getTask('review-task'))?.revision).toBe(revisionAfterFence);

    const lease3 = await board.claimTask({ taskId: 'review-task', seatId: 'coder' });
    expect(lease3.leaseEpoch).toBe(3);
    await board.reportDispatch({
      dispatchId: lease3.dispatchId,
      leaseEpoch: 3,
      outcome: 'completed',
      summary: 'Done again'
    });
    const accepted = await board.acceptTaskReview('review-task', {
      reviewerSeatId: 'reviewer',
      summary: 'LGTM'
    });
    expect(accepted.status).toBe('completed');
    expect(accepted.reviewerSeatId).toBe('reviewer');
    expect(accepted.reviewSummary).toBe('LGTM');

    await board.createTask({ taskId: 'flaky', title: 'Flaky', spec: 'May fail' });
    const d1 = await board.claimTask({ taskId: 'flaky', seatId: 'coder' });
    await board.reportDispatch({
      dispatchId: d1.dispatchId,
      leaseEpoch: d1.leaseEpoch,
      outcome: 'failed',
      summary: 'fail 1'
    });
    const d2 = await board.claimTask({ taskId: 'flaky', seatId: 'coder', retryOf: d1.dispatchId });
    expect(d2.attemptNumber).toBe(2);
    await board.reportDispatch({
      dispatchId: d2.dispatchId,
      leaseEpoch: d2.leaseEpoch,
      outcome: 'failed',
      summary: 'fail 2'
    });
    const d3 = await board.claimTask({ taskId: 'flaky', seatId: 'coder', retryOf: d2.dispatchId });
    expect(d3.attemptNumber).toBe(3);
    await board.reportDispatch({
      dispatchId: d3.dispatchId,
      leaseEpoch: d3.leaseEpoch,
      outcome: 'failed',
      summary: 'fail 3'
    });
    expect((await board.getDispatch(d3.dispatchId))?.status).toBe('circuit_broken');
    expect((await board.getTask('flaky'))?.status).toBe('failed');
    await expect(
      board.claimTask({ taskId: 'flaky', seatId: 'coder', retryOf: d3.dispatchId })
    ).rejects.toThrow(/circuit_broken/);
    await expect(
      board.claimTask({ taskId: 'flaky', seatId: 'coder' })
    ).rejects.toThrow(OrchestrationConflictError);
    expect(await board.evaluateConvergence()).toBe('blocked');

    const reopened = await board.reopenTask('flaky');
    expect(reopened.status).toBe('ready');
    const d4 = await board.claimTask({ taskId: 'flaky', seatId: 'coder', retryOf: d3.dispatchId });
    expect(d4.attemptNumber).toBe(4);
    expect(d4.leaseEpoch).toBe(4);
    await board.reportDispatch({
      dispatchId: d4.dispatchId,
      leaseEpoch: d4.leaseEpoch,
      outcome: 'completed',
      summary: 'recovered'
    });
    expect((await board.getTask('flaky'))?.status).toBe('completed');
  });

  it('supports optimistic-lock shared blackboard entries', async () => {
    const board = createTaskBoard();
    const first = await board.putBlackboard({
      key: 'plan',
      value: { step: 1 },
      authorSeatId: 'lead'
    });
    expect(first.revision).toBe(1);
    await expect(
      board.putBlackboard({
        key: 'plan',
        value: { step: 2 },
        authorSeatId: 'lead',
        expectedRevision: 0
      })
    ).rejects.toThrow(OrchestrationConflictError);
    const second = await board.putBlackboard({
      key: 'plan',
      value: { step: 2 },
      authorSeatId: 'lead',
      expectedRevision: 1
    });
    expect(second.revision).toBe(2);
    expect(second.createdAt).toBe(first.createdAt);
    expect(await board.getBlackboard('plan')).toMatchObject({
      key: 'plan',
      value: { step: 2 },
      revision: 2
    });
    expect((await board.listBlackboard()).map((entry) => entry.key)).toEqual(['plan']);
  });

  it('enforces active-dispatch fencing on claim/reopen/report and treats cancelled tasks as terminal convergence', async () => {
    const board = createTaskBoard();
    await board.createTask({
      taskId: 'fenced-task',
      title: 'Fenced',
      spec: 'Active dispatch fencing',
      assigneeSeatId: 'coder'
    });
    const d1 = await board.claimTask({ taskId: 'fenced-task', seatId: 'coder' });
    await expect(board.claimTask({ taskId: 'fenced-task', seatId: 'coder-2' })).rejects.toThrow(
      OrchestrationConflictError
    );
    await board.updateTask('fenced-task', {
      status: 'blocked',
      blockedByGateId: 'gate-block'
    });
    const reopened = await board.reopenTask('fenced-task');
    expect(reopened.status).toBe('ready');
    expect(reopened.blockedByGateId).toBeUndefined();
    expect(reopened.activeDispatchId).toBeUndefined();
    const fenced = await board.getDispatch(d1.dispatchId);
    expect(fenced).toMatchObject({
      status: 'fenced',
      liveness: 'fenced_unverified',
      fenceReason: 'task_reopened'
    });
    const revisionAfterReopen = (await board.getTask('fenced-task'))!.revision;
    await expect(
      board.reportDispatch({
        dispatchId: d1.dispatchId,
        leaseEpoch: d1.leaseEpoch,
        outcome: 'completed',
        summary: 'late stale worker'
      })
    ).rejects.toThrow(OrchestrationLeaseFencedError);
    expect((await board.getTask('fenced-task'))?.revision).toBe(revisionAfterReopen);
    const d2 = await board.claimTask({ taskId: 'fenced-task', seatId: 'coder-2' });
    expect(d2.leaseEpoch).toBe(2);
    await board.reportDispatch({
      dispatchId: d2.dispatchId,
      leaseEpoch: d2.leaseEpoch,
      outcome: 'completed',
      summary: 'finished'
    });
    expect((await board.getTask('fenced-task'))?.status).toBe('completed');

    const cancelledBoard = createTaskBoard();
    await cancelledBoard.createTask({ taskId: 'a', title: 'A', spec: 'A' });
    await cancelledBoard.createTask({ taskId: 'b', title: 'B', spec: 'B', deps: ['a'] });
    await cancelledBoard.updateTask('a', { status: 'cancelled' });
    expect(await cancelledBoard.evaluateConvergence()).toBe('blocked');
    await cancelledBoard.updateTask('b', { status: 'cancelled' });
    expect(await cancelledBoard.evaluateConvergence()).toBe('all_done');
  });
});

describe('L3-A workspace leases and Git worktrees primitive', () => {
  it('forbids concurrent full-access shared leases while allowing read-only observers', async () => {
    const baseDir = makeTempDir('sdr-l3-ws-shared-');
    const worktreesRoot = makeTempDir('sdr-l3-ws-root-');
    const manager = createWorkspaceManager({ worktreesRoot });

    const full = await manager.acquireWorkspace({
      baseDir,
      ownerId: 'writer-1',
      isolation: 'shared',
      access: 'full-access'
    });
    expect(full.status).toBe('active');
    expect(full.cwd).toBe(fs.realpathSync(baseDir));

    await expect(
      manager.acquireWorkspace({
        baseDir,
        ownerId: 'writer-2',
        isolation: 'shared',
        access: 'full-access'
      })
    ).rejects.toThrow(OrchestrationConflictError);

    const reader1 = await manager.acquireWorkspace({
      baseDir,
      ownerId: 'reader-1',
      isolation: 'shared',
      access: 'read-only'
    });
    const reader2 = await manager.acquireWorkspace({
      baseDir,
      ownerId: 'reader-2',
      isolation: 'shared',
      access: 'read-only'
    });
    expect(reader1.status).toBe('active');
    expect(reader2.status).toBe('active');

    await manager.releaseWorkspace(full.leaseId);
    const nextWriter = await manager.acquireWorkspace({
      baseDir,
      ownerId: 'writer-3',
      isolation: 'shared',
      access: 'full-access'
    });
    expect(nextWriter.status).toBe('active');
    expect((await manager.listWorkspaceLeases()).length).toBe(4);

    await expect(
      manager.acquireWorkspace({
        baseDir: path.join(baseDir, 'missing'),
        ownerId: 'x',
        isolation: 'shared',
        access: 'read-only'
      })
    ).rejects.toThrow(OrchestrationValidationError);
  });

  it('fails closed for non-Git worktree isolation and creates/inspects/removes real Git worktrees', async () => {
    const nonGitDir = makeTempDir('sdr-l3-non-git-');
    const worktreesRoot = makeTempDir('sdr-l3-wt-root-');
    const manager = createWorkspaceManager({ worktreesRoot });
    await expect(
      manager.acquireWorkspace({
        baseDir: nonGitDir,
        ownerId: 'coder',
        isolation: 'worktree',
        access: 'full-access'
      })
    ).rejects.toThrow(OrchestrationWorktreeError);

    const repoDir = makeTempDir('sdr-l3-repo-');
    git(repoDir, ['init']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nline2\nline3\n');
    git(repoDir, ['add', 'app.txt']);
    git(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);

    const lease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'feature/l3-test'
    });
    expect(lease.isolation).toBe('worktree');
    expect(lease.worktreeDir).toBeTruthy();
    expect(lease.cwd).not.toBe(fs.realpathSync(repoDir));
    expect(fs.existsSync(lease.cwd)).toBe(true);
    expect(git(lease.cwd, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feature/l3-test');

    const cleanDiff = await manager.inspectWorkspaceDiff(lease.leaseId);
    expect(cleanDiff.clean).toBe(true);
    expect(cleanDiff.changedFiles).toEqual([]);

    fs.writeFileSync(path.join(lease.cwd, 'app.txt'), 'line1 changed\nline2\nline3\nline4\n');
    const dirtyDiff = await manager.inspectWorkspaceDiff(lease.leaseId);
    expect(dirtyDiff.clean).toBe(false);
    expect(dirtyDiff.changedFiles).toEqual([
      {
        path: 'app.txt',
        status: 'modified',
        additions: 2,
        deletions: 1
      }
    ]);
    expect(dirtyDiff.totalAdditions).toBe(2);
    expect(dirtyDiff.totalDeletions).toBe(1);

    const released = await manager.releaseWorkspace(lease.leaseId, { force: true });
    expect(released.status).toBe('released');
    expect(fs.existsSync(lease.cwd)).toBe(false);
    expect((await manager.getWorkspaceLease(lease.leaseId))?.status).toBe('released');

    const detached = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder-2',
      isolation: 'worktree',
      access: 'full-access'
    });
    expect(fs.existsSync(detached.cwd)).toBe(true);
    await manager.releaseWorkspace(detached.leaseId, { force: true });
    await expect(manager.inspectWorkspaceDiff('missing-lease')).rejects.toThrow();
  });

  it('preserves dirty worktrees by default, reports worktreeFate, counts untracked lines, and refuses symlink/root/cwd collisions', async () => {
    const repoDir = makeTempDir('sdr-l3-wt-fate-repo-');
    const worktreesRoot = makeTempDir('sdr-l3-wt-fate-root-');
    const manager = createWorkspaceManager({ worktreesRoot });
    git(repoDir, ['init']);
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n');
    git(repoDir, ['add', 'base.txt']);
    git(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);

    const symlinkBase = path.join(worktreesRoot, 'repo-link');
    fs.symlinkSync(repoDir, symlinkBase);
    await expect(
      manager.acquireWorkspace({
        baseDir: symlinkBase,
        ownerId: 'coder',
        isolation: 'shared',
        access: 'read-only'
      })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      manager.acquireWorkspace({
        baseDir: '/',
        ownerId: 'coder',
        isolation: 'shared',
        access: 'read-only'
      })
    ).rejects.toThrow(OrchestrationValidationError);

    const dirtyLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder',
      isolation: 'worktree',
      access: 'full-access'
    });
    await expect(
      manager.acquireWorkspace({
        baseDir: dirtyLease.cwd,
        ownerId: 'intruder',
        isolation: 'shared',
        access: 'full-access'
      })
    ).rejects.toThrow(OrchestrationConflictError);

    fs.writeFileSync(path.join(dirtyLease.cwd, 'new-file.txt'), 'one\ntwo\nthree\n');
    const untrackedDiff = await manager.inspectWorkspaceDiff(dirtyLease.leaseId);
    expect(untrackedDiff.changedFiles).toEqual([
      {
        path: 'new-file.txt',
        status: 'untracked',
        additions: 3,
        deletions: 0
      }
    ]);
    expect(untrackedDiff.totalAdditions).toBe(3);
    expect(untrackedDiff.clean).toBe(false);

    const dirtyReleased = await manager.releaseWorkspace(dirtyLease.leaseId);
    expect(dirtyReleased.status).toBe('released');
    expect(dirtyReleased.worktreeFate).toBe('kept_dirty');
    expect(fs.existsSync(dirtyLease.cwd)).toBe(true);
    const dirtyStillKept = await manager.releaseWorkspace(dirtyLease.leaseId, {
      removeWorktree: true
    });
    expect(dirtyStillKept.worktreeFate).toBe('kept_dirty');
    expect(fs.existsSync(dirtyLease.cwd)).toBe(true);
    const dirtyRemoved = await manager.releaseWorkspace(dirtyLease.leaseId, {
      removeWorktree: true,
      force: true
    });
    expect(dirtyRemoved.worktreeFate).toBe('removed');
    expect(fs.existsSync(dirtyLease.cwd)).toBe(false);

    const cleanLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder-clean',
      isolation: 'worktree',
      access: 'read-only'
    });
    const cleanReleased = await manager.releaseWorkspace(cleanLease.leaseId);
    expect(cleanReleased.worktreeFate).toBe('removed');
    expect(fs.existsSync(cleanLease.cwd)).toBe(false);

    const keptLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder-kept',
      isolation: 'worktree',
      access: 'read-only'
    });
    const keptReleased = await manager.releaseWorkspace(keptLease.leaseId, {
      removeWorktree: false
    });
    expect(keptReleased.worktreeFate).toBe('kept');
    expect(fs.existsSync(keptLease.cwd)).toBe(true);

    const forcedLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder-force',
      isolation: 'worktree',
      access: 'full-access'
    });
    fs.writeFileSync(path.join(forcedLease.cwd, 'scratch.txt'), 'dirty\n');
    const forcedReleased = await manager.releaseWorkspace(forcedLease.leaseId, {
      force: true
    });
    expect(forcedReleased.worktreeFate).toBe('removed');
    expect(fs.existsSync(forcedLease.cwd)).toBe(false);
  });
});

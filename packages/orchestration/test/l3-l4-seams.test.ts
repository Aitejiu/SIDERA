import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OrchestrationValidationError,
  createOrchestrationHub,
  createWorkspaceManager
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1'
    }
  });
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createGitRepoFixture(): {
  readonly repoDir: string;
  readonly mainSha: string;
  readonly featureSha: string;
} {
  const repoDir = makeTempDir('sdr-l3-seam-repo-');
  git(repoDir, ['init']);
  git(repoDir, ['checkout', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'seam-test@example.test']);
  git(repoDir, ['config', 'user.name', 'Seam Test']);
  writeFile(path.join(repoDir, 'base.txt'), 'main baseline\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'main commit']);
  const mainSha = git(repoDir, ['rev-parse', 'HEAD']).trim();

  git(repoDir, ['checkout', '-b', 'feature-base']);
  writeFile(path.join(repoDir, 'feature.txt'), 'feature base commit\n');
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'feature base commit']);
  const featureSha = git(repoDir, ['rev-parse', 'HEAD']).trim();
  expect(featureSha).not.toBe(mainSha);

  git(repoDir, ['checkout', 'main']);
  return { repoDir, mainSha, featureSha };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('L3 worktree baseBranch and metadata passthrough seams', () => {
  it('checks out baseBranch in real Git worktrees, validates injection attempts, and exposes baseBranch on leases', async () => {
    const { repoDir, featureSha } = createGitRepoFixture();
    const worktreesRoot = makeTempDir('sdr-l3-seam-worktrees-');
    const manager = createWorkspaceManager({ worktreesRoot });

    const namedLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'seat-coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'task/seam-base',
      baseBranch: 'feature-base'
    });
    expect(namedLease).toMatchObject({
      isolation: 'worktree',
      branchName: 'task/seam-base',
      baseBranch: 'feature-base'
    });
    expect(git(namedLease.cwd, ['rev-parse', 'HEAD']).trim()).toBe(featureSha);
    expect(git(namedLease.cwd, ['branch', '--show-current']).trim()).toBe('task/seam-base');
    expect(fs.readFileSync(path.join(namedLease.cwd, 'feature.txt'), 'utf8')).toContain(
      'feature base commit'
    );
    await manager.releaseWorkspace(namedLease.leaseId, { removeWorktree: true });

    const detachedLease = await manager.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'seat-reviewer',
      isolation: 'worktree',
      access: 'full-access',
      baseBranch: 'feature-base'
    });
    expect(detachedLease.baseBranch).toBe('feature-base');
    expect(git(detachedLease.cwd, ['rev-parse', 'HEAD']).trim()).toBe(featureSha);
    expect(git(detachedLease.cwd, ['branch', '--show-current']).trim()).toBe('');
    await manager.releaseWorkspace(detachedLease.leaseId, { removeWorktree: true });

    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'seat-bad',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'task/bad-base',
        baseBranch: '-malicious'
      })
    ).rejects.toThrow(/baseBranch must be a valid non-flag Git revision/);
    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'seat-bad',
        isolation: 'worktree',
        access: 'full-access',
        branchName: 'task/bad-base',
        baseBranch: '   '
      })
    ).rejects.toThrow(/baseBranch must be a valid non-flag Git revision/);
    await expect(
      manager.acquireWorkspace({
        baseDir: repoDir,
        ownerId: 'seat-bad',
        isolation: 'worktree',
        access: 'full-access',
        branchName: '-malicious-branch',
        baseBranch: 'main'
      })
    ).rejects.toThrow(OrchestrationValidationError);
  });

  it('forwards baseBranch through OrchestrationHub.assignAndWakeTask and rejects flag-like revisions', async () => {
    const { repoDir, featureSha } = createGitRepoFixture();
    const dataDir = makeTempDir('sdr-l3-seam-hub-base-');
    const hub = createOrchestrationHub({ dataDir });
    const run = await hub.createRun({
      runId: 'base-branch-run',
      objective: 'Verify baseBranch seam',
      defaultCwd: repoDir
    });
    await run.seats.registerSeat({
      seatId: 'worker',
      name: 'Worker',
      runtimeId: 'codex',
      onHold: true
    });

    await run.tasks.createTask({
      taskId: 't-valid',
      title: 'Valid base branch task',
      spec: 'Create worktree from feature-base'
    });
    const dispatch = await run.assignAndWakeTask({
      taskId: 't-valid',
      seatId: 'worker',
      baseDir: repoDir,
      isolation: 'worktree',
      branchName: 'task/assign-base',
      baseBranch: 'feature-base'
    });
    expect(dispatch.worktreeLeaseId).toBeTruthy();
    const lease = await run.worktrees.getWorkspaceLease(dispatch.worktreeLeaseId!);
    expect(lease).toMatchObject({ baseBranch: 'feature-base', branchName: 'task/assign-base' });
    expect(git(lease!.cwd, ['rev-parse', 'HEAD']).trim()).toBe(featureSha);

    await run.tasks.createTask({
      taskId: 't-bad',
      title: 'Malicious base branch task',
      spec: 'Must reject flagged revision'
    });
    const leaseCountBefore = (await run.worktrees.listWorkspaceLeases()).length;
    await expect(
      run.assignAndWakeTask({
        taskId: 't-bad',
        seatId: 'worker',
        baseDir: repoDir,
        isolation: 'worktree',
        branchName: 'task/assign-bad',
        baseBranch: '-malicious'
      })
    ).rejects.toThrow(OrchestrationValidationError);
    expect((await run.worktrees.listWorkspaceLeases()).length).toBe(leaseCountBefore);

    await hub.dispose();
  });

  it('passes through metadata on seats, tasks, and gates with validation, cloning, null clearing, and reload persistence', async () => {
    const dataDir = makeTempDir('sdr-l3-seam-meta-');
    const hub1 = createOrchestrationHub({ dataDir });
    const run1 = await hub1.createRun({
      runId: 'meta-run',
      objective: 'Verify metadata passthrough'
    });

    const seatMeta = { tier: 1, tags: ['lead'] };
    const seat = await run1.seats.registerSeat({
      seatId: 'lead',
      name: 'Lead',
      runtimeId: 'claude',
      metadata: seatMeta
    });
    expect(seat.metadata).toEqual({ tier: 1, tags: ['lead'] });
    seatMeta.tier = 99;
    expect((await run1.seats.getSeat('lead'))?.metadata).toEqual({ tier: 1, tags: ['lead'] });
    const updatedSeat = await run1.seats.updateSeat('lead', { metadata: { tier: 2 } });
    expect(updatedSeat.metadata).toEqual({ tier: 2 });
    await expect(
      run1.seats.registerSeat({
        seatId: 'bad-seat',
        name: 'Bad Seat',
        runtimeId: 'claude',
        metadata: [] as unknown as Record<string, unknown>
      })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      run1.seats.updateSeat('lead', {
        metadata: 'not-object' as unknown as Record<string, unknown>
      })
    ).rejects.toThrow(/metadata must be a plain object/);

    const taskWithMeta = await run1.tasks.createTask({
      taskId: 't1',
      title: 'Task one',
      spec: 'Spec one',
      metadata: { priority: 'high', labels: ['a'] }
    });
    expect(taskWithMeta.metadata).toEqual({ priority: 'high', labels: ['a'] });
    const updatedTask = await run1.tasks.updateTask('t1', {
      metadata: { priority: 'low', labels: ['a', 'b'] }
    });
    expect(updatedTask.metadata).toEqual({ priority: 'low', labels: ['a', 'b'] });

    const keptTask = await run1.tasks.createTask({
      taskId: 't2',
      title: 'Task two',
      spec: 'Spec two',
      metadata: { keep: true }
    });
    const renamedTask = await run1.tasks.updateTask('t2', { title: 'Task two renamed' });
    expect(renamedTask.metadata).toEqual({ keep: true });
    expect(keptTask.metadata).toEqual({ keep: true });

    const clearedTask = await run1.tasks.updateTask('t1', { metadata: null });
    expect('metadata' in clearedTask).toBe(false);
    await expect(
      run1.tasks.createTask({
        taskId: 't-bad',
        title: 'Bad task',
        spec: 'Spec bad',
        metadata: ['bad'] as unknown as Record<string, unknown>
      })
    ).rejects.toThrow(/metadata must be a plain object/);
    await expect(
      run1.tasks.updateTask('t2', {
        metadata: 42 as unknown as Record<string, unknown>
      })
    ).rejects.toThrow(/metadata must be a plain object/);

    const gate = await run1.gates.openGate({
      kind: 'approval',
      question: 'Approve deployment?',
      metadata: { source: 'ui', depth: { step: 1 } }
    });
    expect(gate.metadata).toEqual({ source: 'ui', depth: { step: 1 } });
    expect((await run1.gates.getGate(gate.gateId))?.metadata).toEqual({
      source: 'ui',
      depth: { step: 1 }
    });
    await expect(
      run1.gates.openGate({
        kind: 'approval',
        question: 'Bad metadata gate?',
        metadata: [] as unknown as Record<string, unknown>
      })
    ).rejects.toThrow(/metadata must be a plain object/);

    await hub1.dispose();

    const hub2 = createOrchestrationHub({ dataDir });
    const run2 = await hub2.openRun('meta-run');
    expect((await run2.seats.getSeat('lead'))?.metadata).toEqual({ tier: 2 });
    expect((await run2.tasks.getTask('t2'))?.metadata).toEqual({ keep: true });
    const reloadedT1 = await run2.tasks.getTask('t1');
    expect(reloadedT1).toBeTruthy();
    expect('metadata' in reloadedT1!).toBe(false);
    expect((await run2.gates.getGate(gate.gateId))?.metadata).toEqual({
      source: 'ui',
      depth: { step: 1 }
    });
    await hub2.dispose();
  });
});

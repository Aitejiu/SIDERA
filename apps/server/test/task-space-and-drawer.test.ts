import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import {
  createFakeActorHost,
  type ActorTurnRequest
} from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  openSseClient,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const sseClients: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const client of sseClients.splice(0).reverse()) {
    try {
      client.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function mcpToolCallFromRequest(
  request: ActorTurnRequest,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly isError: boolean; readonly text: string }> {
  const config = request.mcpServers?.[0];
  if (!config || config.transport !== 'http') {
    throw new Error('Actor request missing HTTP coordination MCP config');
  }
  const response = await fetch(config.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.headers ?? {})
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  const json = (await response.json()) as Record<string, any>;
  return {
    status: response.status,
    isError: json?.result?.isError === true,
    text: json?.result?.content?.[0]?.text ?? ''
  };
}

describe('L4-A task-space and workspace-drawer modules', () => {
  it('runs the worktree task lifecycle, gates, SSE events, and hardened workspace drawer', async () => {
    const { repoDir, initialBranch } = createTempGitRepo('sdr-l4-task-repo-');
    const dataDir = makeTempDir('sdr-l4-task-data-');
    const defaultCwd = makeTempDir('sdr-l4-task-cwd-');

    const coderDone = deferred<ActorTurnRequest>();
    const reviewerDone = deferred<ActorTurnRequest>();
    const reviewerRequests: ActorTurnRequest[] = [];
    const actorHost = createFakeActorHost({
      handlers: {
        'coder-1': async (request) => {
          try {
            fs.appendFileSync(path.join(request.cwd, 'README.md'), 'Coder change\n', 'utf8');
            const report = await mcpToolCallFromRequest(request, 'orch_task_report', {
              outcome: 'in_review',
              summary: 'Implemented in worktree'
            });
            if (report.isError) throw new Error(report.text);
            coderDone.resolve(request);
          } catch (err) {
            coderDone.reject(err);
            throw err;
          }
          return { assistantText: 'coder completed', outcome: 'completed' };
        },
        'reviewer-1': (request) => {
          reviewerRequests.push(request);
          reviewerDone.resolve(request);
          return { assistantText: 'reviewed', outcome: 'completed' };
        }
      }
    });

    const server = await createSideraServer({
      dataDir,
      defaultWorkspaceCwd: defaultCwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: createFakeRuntime(),
      actorHost
    });
    servers.push(server);
    const app = server.app;
    const listenInfo = await server.listen({ host: '127.0.0.1', port: 0 });

    const emptyList = await app.inject({ method: 'GET', url: '/api/task-spaces' });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual({ spaces: [] });

    const createSpace = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Cleanroom Sprint',
        projectPath: repoDir,
        objective: 'Ship the isolated feature',
        initialSeats: [
          { seatId: 'coder-1', profileId: 'coder', runtimeId: 'codex' },
          {
            seatId: 'reviewer-1',
            profileId: 'reviewer',
            runtimeId: 'codex',
            onHold: true
          }
        ]
      }
    });
    expect(createSpace.statusCode).toBe(201);
    const created = createSpace.json();
    const spaceId = created.space.spaceId as string;
    const runId = created.space.runId as string;
    expect(spaceId).toBeTruthy();
    expect(runId).toBeTruthy();
    expect(created.space).toMatchObject({
      title: 'Cleanroom Sprint',
      projectPath: repoDir,
      archived: false
    });
    expect(created.runState.objective).toBe('Ship the isolated feature');
    const seats = created.seats as Array<Record<string, any>>;
    const coderSeat = seats.find((seat) => seat.seatId === 'coder-1');
    const reviewerSeat = seats.find((seat) => seat.seatId === 'reviewer-1');
    expect(coderSeat).toMatchObject({
      seatId: 'coder-1',
      runtimeId: 'codex',
      avatar: 'pixel:coder'
    });
    expect(reviewerSeat).toMatchObject({
      seatId: 'reviewer-1',
      avatar: 'pixel:reviewer',
      onHold: true,
      permissions: { mode: 'read-only' }
    });

    const sse = await openSseClient(`${listenInfo.url}/api/task-spaces/${spaceId}/events`);
    sseClients.push(sse);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const createTask = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/tasks`,
      payload: {
        title: 'Implement feature',
        spec: 'Modify README.md inside the isolated worktree',
        requiresReview: true
      }
    });
    expect(createTask.statusCode).toBe(200);
    const task = createTask.json().task as Record<string, any>;
    const taskId = task.taskId as string;
    expect(task).toMatchObject({
      title: 'Implement feature',
      status: 'ready',
      requiresReview: true
    });

    const listWithTask = await app.inject({ method: 'GET', url: '/api/task-spaces' });
    expect(listWithTask.json().spaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          spaceId,
          totalTasks: 1,
          counts: expect.objectContaining({ totalTasks: 1 })
        })
      ])
    );

    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}/dispatch`,
      payload: { seatId: 'coder-1', isolation: 'worktree' }
    });
    expect(dispatchRes.statusCode).toBe(202);
    const dispatch = dispatchRes.json().dispatch as Record<string, any>;
    expect(dispatch.dispatchId).toBeTruthy();
    expect(dispatch.worktreeLeaseId).toBeTruthy();
    expect(dispatch.isolation).toBeUndefined();
    const leaseId = dispatch.worktreeLeaseId as string;

    const coderRequest = await withTimeout(coderDone.promise, 6000, 'coder turn');
    expect(coderRequest.cwd).not.toBe(repoDir);
    expect(coderRequest.cwd.startsWith(path.join(dataDir, 'worktrees'))).toBe(true);
    const worktreeCwd = coderRequest.cwd;
    expect(fs.existsSync(path.join(worktreeCwd, 'README.md'))).toBe(true);
    expect(fs.readFileSync(path.join(worktreeCwd, 'README.md'), 'utf8')).toContain(
      'Coder change'
    );
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).not.toContain(
      'Coder change'
    );

    let snapshot: Record<string, any> = {};
    await waitForCondition(async () => {
      const response = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      if (response.statusCode !== 200) return false;
      snapshot = response.json() as Record<string, any>;
      const currentTask = (snapshot.tasks as Array<Record<string, any>>).find(
        (entry) => entry.taskId === taskId
      );
      return currentTask?.status === 'in_review';
    });
    const inReviewTask = (snapshot.tasks as Array<Record<string, any>>).find(
      (entry) => entry.taskId === taskId
    );
    expect(inReviewTask?.worktreeCwd).toBe(worktreeCwd);
    const lease = (snapshot.worktreeLeases as Array<Record<string, any>>).find(
      (entry) => entry.leaseId === leaseId
    );
    expect(lease).toMatchObject({
      leaseId,
      cwd: worktreeCwd,
      isolation: 'worktree',
      status: 'released',
      worktreeFate: 'kept'
    });

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}/diff`
    });
    expect(diffRes.statusCode).toBe(200);
    const diffBody = diffRes.json();
    expect(diffBody.diffStat.changedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'README.md',
          status: 'modified',
          additions: 1
        })
      ])
    );
    expect(diffBody.diffStat.totalAdditions).toBeGreaterThanOrEqual(1);
    expect(diffBody.patch).toContain('+Coder change');
    expect(diffBody.leaseId).toBe(leaseId);

    const dispatchReviewRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}/dispatch-review`,
      payload: {
        reviewerSeatId: 'reviewer-1',
        instructions: 'Inspect the isolated worktree diff carefully.'
      }
    });
    expect(dispatchReviewRes.statusCode).toBe(202);
    expect(dispatchReviewRes.json()).toMatchObject({
      dispatched: true,
      taskId,
      reviewerSeatId: 'reviewer-1',
      mail: expect.objectContaining({
        act: 'request',
        subject: `[task:${taskId}] Review request`
      })
    });

    const releaseHold = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/seats/reviewer-1`,
      payload: { onHold: false }
    });
    expect(releaseHold.statusCode).toBe(200);
    expect(releaseHold.json().seat.onHold).toBe(false);

    const reviewerRequest = await withTimeout(reviewerDone.promise, 6000, 'reviewer turn');
    expect(reviewerRequest.cwd).toBe(worktreeCwd);
    expect(reviewerRequest.effectivePermissions?.mode).toBe('read-only');
    expect(reviewerRequest.prompt).toContain('Inspect the isolated worktree diff carefully.');
    expect(reviewerRequests.length).toBeGreaterThanOrEqual(1);

    const openGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates`,
      payload: {
        kind: 'approval',
        question: 'Approve the isolated release?',
        options: ['yes', 'no'],
        requestedBySeatId: 'coder-1'
      }
    });
    expect(openGate.statusCode).toBe(200);
    const gateId = openGate.json().gate.gateId as string;
    expect(openGate.json().gate).toMatchObject({ status: 'pending' });

    const resolveGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates/${gateId}/resolve`,
      payload: {
        status: 'approved',
        resolution: 'Looks good to merge',
        chosenOption: 'yes',
        resolvedBy: 'human'
      }
    });
    expect(resolveGate.statusCode).toBe(200);
    expect(resolveGate.json().gate).toMatchObject({
      gateId,
      status: 'resolved',
      resolution: 'Looks good to merge',
      chosenOption: 'yes',
      resolvedBy: 'human'
    });

    const putBlackboard = await app.inject({
      method: 'PUT',
      url: `/api/task-spaces/${spaceId}/blackboard/plan`,
      payload: { value: { step: 'merge', ok: true }, authorSeatId: 'human' }
    });
    expect(putBlackboard.statusCode).toBe(200);
    expect(putBlackboard.json().entry).toMatchObject({
      key: 'plan',
      value: { step: 'merge', ok: true },
      revision: 1
    });
    const staleBlackboard = await app.inject({
      method: 'PUT',
      url: `/api/task-spaces/${spaceId}/blackboard/plan`,
      payload: { value: { step: 'stale' }, expectedRevision: 99 }
    });
    expect(staleBlackboard.statusCode).toBe(409);

    const acceptReview = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}`,
      payload: {
        action: 'accept_review',
        reviewerSeatId: 'reviewer-1',
        summary: 'Approved after review'
      }
    });
    expect(acceptReview.statusCode).toBe(200);
    expect(acceptReview.json().task).toMatchObject({
      taskId,
      status: 'completed',
      reviewerSeatId: 'reviewer-1',
      reviewSummary: 'Approved after review'
    });

    await waitForCondition(async () => {
      const response = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const body = response.json() as Record<string, any>;
      const currentTask = (body.tasks as Array<Record<string, any>>).find(
        (entry) => entry.taskId === taskId
      );
      return currentTask?.status === 'completed' && body.convergence === 'all_done';
    });

    const createdEvent = await sse.waitFor((event) => event.kind === 'task_created');
    expect(createdEvent.event.runId).toBe(runId);
    await sse.waitFor((event) => event.kind === 'task_claimed');
    await sse.waitFor((event) => event.kind === 'gate_opened');
    const resolvedEvent = await sse.waitFor((event) => event.kind === 'gate_resolved');
    expect(resolvedEvent.event.seq).toBeGreaterThan(createdEvent.event.seq);

    // Workspace drawer hardening checks.
    const outsideDir = makeTempDir('sdr-l4-outside-');
    writeFile(path.join(outsideDir, 'outside.txt'), 'TOP SECRET OUTSIDE FILE\n');
    writeFile(path.join(repoDir, 'src', 'app.ts'), 'export const value = 42;\n');
    fs.appendFileSync(path.join(repoDir, 'README.md'), 'Repo edit\n', 'utf8');
    writeFile(path.join(repoDir, 'bin.dat'), Buffer.from([1, 0, 2, 3]));
    writeFile(path.join(repoDir, 'big.txt'), 'A'.repeat(300 * 1024));
    fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(repoDir, 'escape.txt'));
    fs.symlinkSync(outsideDir, path.join(repoDir, 'escape-dir'));
    const symlinkRoot = path.join(makeTempDir('sdr-l4-linkroot-'), 'outside-link');
    fs.symlinkSync(outsideDir, symlinkRoot);

    const tree = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(repoDir)}`
    });
    expect(tree.statusCode).toBe(200);
    const treeEntries = tree.json().entries as Array<Record<string, any>>;
    expect(treeEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'src', kind: 'dir', path: 'src' }),
        expect.objectContaining({
          name: '.git',
          kind: 'dir',
          ignoredOrHeavy: true
        }),
        expect.objectContaining({ name: 'README.md', kind: 'file', path: 'README.md' })
      ])
    );
    const firstFileIndex = treeEntries.findIndex((entry) => entry.kind === 'file');
    const lastDirIndex = treeEntries.reduce(
      (last, entry, index) => (entry.kind === 'dir' ? index : last),
      -1
    );
    expect(lastDirIndex).toBeLessThan(firstFileIndex);

    const subTree = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(repoDir)}&path=src`
    });
    expect(subTree.statusCode).toBe(200);
    expect(subTree.json().entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'app.ts', path: 'src/app.ts', kind: 'file' })
      ])
    );

    const filePreview = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(repoDir)}&path=README.md`
    });
    expect(filePreview.statusCode).toBe(200);
    expect(filePreview.json()).toMatchObject({
      path: 'README.md',
      binary: false,
      truncated: false
    });
    expect(filePreview.json().content).toContain('# Cleanroom demo');
    expect(filePreview.json().content).toContain('Repo edit');

    const truncatedPreview = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(repoDir)}&path=big.txt`
    });
    expect(truncatedPreview.statusCode).toBe(200);
    expect(truncatedPreview.json().truncated).toBe(true);
    expect(truncatedPreview.json().content.length).toBeLessThanOrEqual(256 * 1024);

    const binaryPreview = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(repoDir)}&path=bin.dat`
    });
    expect(binaryPreview.statusCode).toBe(200);
    expect(binaryPreview.json()).toMatchObject({ binary: true, content: '' });

    const traversal = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(repoDir)}&path=${encodeURIComponent('../outside.txt')}`
    });
    expect(traversal.statusCode).toBe(403);

    const symlinkEscape = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(repoDir)}&path=escape.txt`
    });
    expect(symlinkEscape.statusCode).toBe(403);

    const symlinkDirEscape = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(repoDir)}&path=escape-dir`
    });
    expect(symlinkDirEscape.statusCode).toBe(403);

    const disallowedRoot = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(outsideDir)}`
    });
    expect(disallowedRoot.statusCode).toBe(403);
    expect(disallowedRoot.json().error).toBe('root_not_allowed');

    const symlinkRootRes = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(symlinkRoot)}`
    });
    expect(symlinkRootRes.statusCode).toBe(403);

    const gitStatus = await app.inject({
      method: 'GET',
      url: `/api/workspace/git-status?root=${encodeURIComponent(repoDir)}`
    });
    expect(gitStatus.statusCode).toBe(200);
    expect(gitStatus.json().isGitRepo).toBe(true);
    expect(gitStatus.json().branch).toBe(initialBranch);
    expect(gitStatus.json().files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'README.md', status: 'M' }),
        expect.objectContaining({ path: 'src/app.ts', status: '?' })
      ])
    );

    const gitDiff = await app.inject({
      method: 'GET',
      url: `/api/workspace/git-diff?root=${encodeURIComponent(repoDir)}`
    });
    expect(gitDiff.statusCode).toBe(200);
    expect(gitDiff.json().isGitRepo).toBe(true);
    expect(gitDiff.json().diff).toContain('+Repo edit');

    const untrackedDiff = await app.inject({
      method: 'GET',
      url: `/api/workspace/git-diff?root=${encodeURIComponent(repoDir)}&path=src/app.ts`
    });
    expect(untrackedDiff.statusCode).toBe(200);
    expect(untrackedDiff.json()).toMatchObject({
      isGitRepo: true,
      path: 'src/app.ts',
      untracked: true
    });
    expect(untrackedDiff.json().diff).toContain('+export const value = 42;');

    const nonGitDir = makeTempDir('sdr-l4-nongit-');
    writeFile(path.join(nonGitDir, 'notes.txt'), 'plain folder\n');
    const chatWithNonGit = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: nonGitDir }
    });
    expect(chatWithNonGit.statusCode).toBe(200);
    const nonGitTree = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(nonGitDir)}`
    });
    expect(nonGitTree.statusCode).toBe(200);
    expect(nonGitTree.json().entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'notes.txt', kind: 'file' })])
    );
    const nonGitStatus = await app.inject({
      method: 'GET',
      url: `/api/workspace/git-status?root=${encodeURIComponent(nonGitDir)}`
    });
    expect(nonGitStatus.statusCode).toBe(200);
    expect(nonGitStatus.json()).toEqual({ isGitRepo: false, branch: null, files: [] });
    const nonGitDiff = await app.inject({
      method: 'GET',
      url: `/api/workspace/git-diff?root=${encodeURIComponent(nonGitDir)}`
    });
    expect(nonGitDiff.statusCode).toBe(200);
    expect(nonGitDiff.json()).toMatchObject({ isGitRepo: false, diff: '' });

    const deleteSpace = await app.inject({
      method: 'DELETE',
      url: `/api/task-spaces/${spaceId}`
    });
    expect(deleteSpace.statusCode).toBe(200);
    expect(deleteSpace.json()).toEqual({ deleted: true, spaceId });
    const afterDeleteList = await app.inject({ method: 'GET', url: '/api/task-spaces' });
    expect(afterDeleteList.json().spaces).toEqual([]);
  });
});

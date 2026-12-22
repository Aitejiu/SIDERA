import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import { createFakeActorHost, type ActorPort } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const __dirname = path.dirname(fileURLToPath(import.meta.url));

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

function runDir(dataDir: string, runId: string): string {
  return path.join(dataDir, 'orchestration', 'runs', runId);
}

function readRunState(dataDir: string, runId: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(path.join(runDir(dataDir, runId), 'state.json'), 'utf8')) as Record<string, any>;
}

function readMailbox(dataDir: string, runId: string, seatId: string): Array<Record<string, any>> {
  const filePath = path.join(runDir(dataDir, runId), 'mailboxes', `${seatId}.json`);
  if (!fs.existsSync(filePath)) return [];
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Array<Record<string, any>>;
}

function readEvents(dataDir: string, runId: string): Array<Record<string, any>> {
  const filePath = path.join(runDir(dataDir, runId), 'events.jsonl');
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function extractWakeupPayload(promptText: string): Record<string, any> | null {
  const match = /<sidera_dispatch_wakeup>\s*([\s\S]*?)\s*<\/sidera_dispatch_wakeup>/.exec(
    promptText
  );
  if (!match?.[1]) return null;
  try {
    return JSON.parse(match[1]) as Record<string, any>;
  } catch {
    return null;
  }
}

async function startServer(options: {
  readonly fakeRuntime?: ReturnType<typeof createFakeRuntime>;
  readonly wakeupQuietWindowMs?: number;
  readonly presenceTtlMs?: number;
  readonly dataDir?: string;
  readonly actorHost?: ActorPort;
}) {
  const dataDir = options.dataDir ?? makeTempDir('sdr-step2b-data-');
  const defaultWorkspaceCwd = makeTempDir('sdr-step2b-cwd-');
  const fakeRuntime = options.fakeRuntime ?? createFakeRuntime();
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: fakeRuntime,
    ...(options.actorHost !== undefined ? { actorHost: options.actorHost } : {}),
    ...(options.wakeupQuietWindowMs !== undefined
      ? { wakeupQuietWindowMs: options.wakeupQuietWindowMs }
      : {}),
    ...(options.presenceTtlMs !== undefined ? { presenceTtlMs: options.presenceTtlMs } : {})
  });
  servers.push(server);
  return { server, app: server.app, dataDir, fakeRuntime };
}

describe('Step 2B task-space on L3 OrchestrationHub', () => {
  it('removes the L4 parallel worktree/wakeup kernel files', () => {
    const taskSpaceDir = path.resolve(__dirname, '../src/modules/task-space');
    expect(fs.existsSync(path.join(taskSpaceDir, 'git-ops.ts'))).toBe(false);
    expect(fs.existsSync(path.join(taskSpaceDir, 'wakeup-coalescer.ts'))).toBe(false);
  });

  it('runs worktree leases, diff, merge and conflict recovery on the persistent L3 ledger', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[step2b-coder]', barrierId: 'step2b-coder-barrier', replyText: 'coder done' },
        { matchText: '[step2b-reviewer]', replyText: 'reviewer read-only done' }
      ]
    });
    const { server, app, dataDir } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40
    });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Step 2B L3 Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;

    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(managerRes.statusCode).toBe(200);
    const managerChatId = managerRes.json().chatId as string;

    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'Step 2B 合入需求', goal: '验证 L3 账本闭环' }
    });
    expect(demandRes.statusCode).toBe(200);
    const demandId = demandRes.json().demandId as string;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false;
    });

    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'L3 Worktree One' }
    });
    expect(subtopicRes.statusCode).toBe(200);
    const subtopicId = subtopicRes.json().subtopicId as string;
    const branch = subtopicRes.json().branch as string;
    const worktreePath = subtopicRes.json().worktreePath as string;
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);

    const dispatchCoder = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[step2b-coder] implement change' }
    });
    expect(dispatchCoder.statusCode).toBe(202);
    const coderChatId = dispatchCoder.json().chatId as string;
    await fakeRuntime.waitForBarrier('step2b-coder-barrier', 6000);

    const lockedDispatch = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'qa', prompt: 'should be blocked by L3 workspace lock' }
    });
    expect(lockedDispatch.statusCode).toBe(409);
    expect(lockedDispatch.json().error).toBe('subtopic_write_locked');

    const dispatchReviewer = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'reviewer', prompt: '[step2b-reviewer] inspect read-only' }
    });
    expect(dispatchReviewer.statusCode).toBe(202);
    expect(dispatchReviewer.json().readOnly).toBe(true);
    const reviewerChatId = dispatchReviewer.json().chatId as string;
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.reviewer?.status === 'completed';
    });

    const stateDuringRun = readRunState(dataDir, runId);
    const seats = Object.values(stateDuringRun.seats ?? {}) as Array<Record<string, any>>;
    const managerSeat = seats.find((seat) => seat.seatId === 'manager');
    expect(managerSeat).toMatchObject({ boundSessionId: managerChatId });
    expect(
      seats.some((seat) => seat.boundSessionId === coderChatId && seat.seatId.includes('coder'))
    ).toBe(true);
    const reviewerSeat = seats.find((seat) => seat.boundSessionId === reviewerChatId);
    expect(reviewerSeat).toMatchObject({
      seatId: `peer:${subtopicId}:reviewer`,
      permissions: { mode: 'read-only' }
    });
    const leases = Object.values(stateDuringRun.workspaceLeases ?? {}) as Array<Record<string, any>>;
    expect(
      leases.some(
        (lease) =>
          lease.branchName === branch &&
          typeof lease.baseCommit === 'string' &&
          lease.baseCommit.length > 0
      )
    ).toBe(true);
    expect(
      fakeRuntime
        .getOpenedSessions()
        .some(
          (record) =>
            record.options.cwd === worktreePath &&
            record.options.permissions?.mode === 'read-only'
        )
    ).toBe(true);

    const readmePath = path.join(worktreePath, 'README.md');
    fs.appendFileSync(readmePath, 'Step2B L3 change\n', 'utf8');
    execFileSync('git', ['-C', worktreePath, 'add', 'README.md']);
    execFileSync('git', ['-C', worktreePath, 'commit', '-q', '-m', 'feat: step2b l3 change']);
    fakeRuntime.releaseBarrier('step2b-coder-barrier');
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/diff`
    });
    expect(diffRes.statusCode).toBe(200);
    expect(diffRes.json()).toMatchObject({
      cwd: worktreePath,
      branch
    });
    expect(diffRes.json().patch).toContain('+Step2B L3 change');
    expect(diffRes.json().headCommit).toBeTruthy();
    expect(diffRes.json().diffStat.changedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'README.md', status: 'modified' })
      ])
    );

    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;
    const openMergeGate = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: cliHeaders,
      payload: {
        asChatId: managerChatId,
        spaceId,
        demandId,
        kind: 'awaiting_merge'
      }
    });
    expect(openMergeGate.statusCode).toBe(200);
    const statePending = readRunState(dataDir, runId);
    const pendingGate = (Object.values(statePending.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.status === 'pending' &&
        gate.metadata?.demandId === demandId &&
        gate.metadata?.gateType === 'awaiting_merge'
    );
    expect(pendingGate).toMatchObject({ kind: 'review', status: 'pending' });

    const approveMerge = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(approveMerge.statusCode).toBe(200);
    expect(approveMerge.json()).toMatchObject({
      status: 'done',
      mergedSubtopicIds: expect.arrayContaining([subtopicId])
    });
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toContain(
      'Step2B L3 change'
    );
    const stateAfterMerge = readRunState(dataDir, runId);
    const resolvedGate = (Object.values(stateAfterMerge.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) => gate.gateId === pendingGate!.gateId
    );
    expect(resolvedGate).toMatchObject({ status: 'resolved', resolvedBy: 'human' });
    const eventsAfterMerge = readEvents(dataDir, runId);
    expect(eventsAfterMerge.some((event) => event.kind === 'workspace_merged')).toBe(true);

    // Conflict recovery keeps the worktree reattached via L3 reattachWorkspace.
    const conflictDemandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'Step2B Conflict Demand', goal: '验证冲突回退' }
    });
    expect(conflictDemandRes.statusCode).toBe(200);
    const conflictDemandId = conflictDemandRes.json().demandId as string;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false;
    });
    const conflictSubtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId: conflictDemandId, title: 'Conflict Branch' }
    });
    expect(conflictSubtopicRes.statusCode).toBe(200);
    const conflictSubtopicId = conflictSubtopicRes.json().subtopicId as string;
    const conflictWorktreePath = conflictSubtopicRes.json().worktreePath as string;
    writeFile(path.join(conflictWorktreePath, 'conflict.txt'), 'branch side\n');
    writeFile(path.join(repoDir, 'conflict.txt'), 'base side\n');
    execFileSync('git', ['-C', repoDir, 'add', 'conflict.txt']);
    execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'base side conflict']);

    const openConflictGate = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: cliHeaders,
      payload: {
        asChatId: managerChatId,
        spaceId,
        demandId: conflictDemandId,
        kind: 'awaiting_merge'
      }
    });
    expect(openConflictGate.statusCode).toBe(200);
    const conflictResolve = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${conflictDemandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(conflictResolve.statusCode).toBe(409);
    expect(conflictResolve.json().error).toBe('merge_conflict');
    expect(fs.existsSync(path.join(conflictWorktreePath, '.git'))).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'conflict.txt'), 'utf8')).toContain('base side');
    const stateAfterConflict = readRunState(dataDir, runId);
    const conflictGate = (Object.values(stateAfterConflict.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.metadata?.demandId === conflictDemandId &&
        gate.metadata?.gateType === 'awaiting_merge'
    );
    expect(conflictGate).toMatchObject({ status: 'pending' });
    expect(fs.existsSync(conflictWorktreePath)).toBe(true);
    expect(conflictSubtopicId.length).toBeGreaterThan(0);
  }, 30_000);

  it('persists receipts, presence TTL holds, merged wakeups and Chats streaming on L3', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-hold-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[step2b-hold-demand]', replyText: 'demand handled' },
        { matchText: '[step2b-hold-coder-a]', replyText: 'hold worker A done' },
        { matchText: '[step2b-hold-coder-b]', replyText: 'hold worker B done' },
        { matchText: '[step2b-hold-coder-c]', replyText: 'hold worker C done' },
        { matchText: '[step2b-hold-coder-d]', replyText: 'hold worker D done' },
        {
          matchText: '[step2b-human-manager]',
          replyText: 'human manager reply',
          barrierId: 'step2b-human-barrier'
        },
        { matchText: '<sidera_dispatch_wakeup>', replyText: 'merged manager wakeup handled' },
        { matchText: '<sidera_dispatch_wakeup>', replyText: 'ttl wakeup handled' },
        { matchText: '<sidera_dispatch_wakeup>', replyText: 'human idle wakeup handled' }
      ]
    });
    const { app, dataDir, fakeRuntime: runtime } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40,
      presenceTtlMs: 2000
    });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Step 2B Hold Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(managerRes.statusCode).toBe(200);
    const managerChatId = managerRes.json().chatId as string;
    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: '[step2b-hold-demand] 驻留需求' }
    });
    expect(demandRes.statusCode).toBe(200);
    const demandId = demandRes.json().demandId as string;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false && detail.json().state.turnCount >= 1;
    });

    const createSubtopic = async (title: string): Promise<string> => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: { demandId, title }
      });
      expect(res.statusCode).toBe(200);
      return res.json().subtopicId as string;
    };
    const dispatchCoder = async (subtopicId: string, prompt: string): Promise<void> => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt }
      });
      expect(res.statusCode).toBe(202);
    };
    const waitSubtopicCompleted = async (subtopicId: string): Promise<void> => {
      await waitForCondition(async () => {
        const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
        const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
          (entry) => entry.subtopicId === subtopicId
        );
        return subtopic?.sessions?.coder?.status === 'completed';
      });
    };

    const subtopicA = await createSubtopic('Hold A');
    const subtopicB = await createSubtopic('Hold B');
    const presenceOn = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: true, reason: 'typing' }
    });
    expect(presenceOn.statusCode).toBe(200);
    expect(presenceOn.json().presence.active).toBe(true);

    await dispatchCoder(subtopicA, '[step2b-hold-coder-a] first held worker');
    await dispatchCoder(subtopicB, '[step2b-hold-coder-b] second held worker');
    await waitSubtopicCompleted(subtopicA);
    await waitSubtopicCompleted(subtopicB);

    const mailboxHeld = readMailbox(dataDir, runId, 'manager');
    const heldReceipts = mailboxHeld.filter((mail) =>
      String(mail.subject ?? '').startsWith('sidera_receipt:')
    );
    expect(heldReceipts).toHaveLength(2);
    expect(heldReceipts.every((mail) => mail.status === 'active')).toBe(true);
    const heldSubtopicIds = heldReceipts.map(
      (mail) => (JSON.parse(String(mail.body)) as Record<string, any>).subtopicId
    );
    expect(heldSubtopicIds).toEqual(expect.arrayContaining([subtopicA, subtopicB]));

    const inboxHeld = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
    });
    expect(inboxHeld.json()).toMatchObject({
      chatId: managerChatId,
      count: 2,
      held: true,
      presenceActive: true,
      managerRunning: false
    });
    expect(
      (inboxHeld.json().items as Array<Record<string, any>>).map((item) => item.subtopicId)
    ).toEqual(expect.arrayContaining([subtopicA, subtopicB]));

    const ledgerBeforeRelease = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;

    const presenceOff = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: false }
    });
    expect(presenceOff.statusCode).toBe(200);
    expect(presenceOff.json()).toMatchObject({
      delivered: true,
      held: false,
      count: 2
    });

    let mergedPayload: Record<string, any> | null = null;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      if (detail.json().running || ledger.length <= ledgerBeforeRelease) return false;
      const parsed = extractWakeupPayload(String(ledger[ledger.length - 1]?.userText ?? ''));
      if (!parsed) return false;
      mergedPayload = parsed;
      return true;
    }, 8000);
    expect(mergedPayload!.count).toBe(2);
    expect(
      (mergedPayload!.receipts as Array<Record<string, any>>).map((receipt) => receipt.subtopicId)
    ).toEqual(expect.arrayContaining([subtopicA, subtopicB]));

    const mailboxSettled = readMailbox(dataDir, runId, 'manager');
    const settledReceipts = mailboxSettled.filter((mail) =>
      String(mail.subject ?? '').startsWith('sidera_receipt:')
    );
    expect(settledReceipts).toHaveLength(2);
    expect(settledReceipts.every((mail) => mail.status === 'settled')).toBe(true);

    const inputsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}/inputs`
    });
    expect(inputsRes.statusCode).toBe(200);
    const inputs = inputsRes.json().data as Array<Record<string, any>>;
    const wakeupInputs = inputs.filter(
      (input) => extractWakeupPayload(String(input.text ?? '')) !== null
    );
    expect(wakeupInputs).toHaveLength(1);
    expect(wakeupInputs[0]).toMatchObject({ status: 'succeeded' });
    expect(typeof wakeupInputs[0]!.executionId).toBe('string');

    const recordsRes = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}/records?limit=1000`
    });
    expect(recordsRes.statusCode).toBe(200);
    const records = recordsRes.json().data.records as Array<Record<string, any>>;
    const wakeupInputId = wakeupInputs[0]!.inputId as string;
    const executionId = wakeupInputs[0]!.executionId as string;
    expect(
      records.some(
        (record) =>
          record.kind === 'input.submitted' &&
          record.data?.inputId === wakeupInputId &&
          String(record.data?.text ?? '').includes('<sidera_dispatch_wakeup>')
      )
    ).toBe(true);
    const execRecords = records.filter((record) => record.executionId === executionId);
    expect(execRecords.map((record) => record.kind)).toEqual(
      expect.arrayContaining([
        'input.accepted',
        'reply.delta',
        'terminal',
        'input.finished'
      ])
    );
    expect(
      execRecords.some(
        (record) => record.kind === 'reply.delta' && record.data?.delta === 'merged manager wakeup handled'
      )
    ).toBe(true);
    expect(
      execRecords.some(
        (record) => record.kind === 'terminal' && record.data?.outcome === 'succeeded'
      )
    ).toBe(true);
    expect(
      execRecords.some(
        (record) => record.kind === 'input.finished' && record.data?.state === 'succeeded'
      )
    ).toBe(true);

    // Presence TTL auto-expiry triggers L3 seat_hold_expired and delivers the held receipt.
    const subtopicC = await createSubtopic('Hold C');
    const presenceTtlOn = await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: true, reason: 'typing' }
    });
    expect(presenceTtlOn.statusCode).toBe(200);
    await dispatchCoder(subtopicC, '[step2b-hold-coder-c] ttl held worker');
    await waitSubtopicCompleted(subtopicC);
    await waitForCondition(() => {
      const mailbox = readMailbox(dataDir, runId, 'manager');
      return mailbox.some((mail) => {
        if (mail.status !== 'active') return false;
        if (!String(mail.subject ?? '').startsWith('sidera_receipt:')) return false;
        const receipt = JSON.parse(String(mail.body)) as Record<string, any>;
        return receipt.subtopicId === subtopicC;
      });
    });
    let ttlPayload: Record<string, any> | null = null;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      if (detail.json().running) return false;
      const parsed = extractWakeupPayload(String(ledger[ledger.length - 1]?.userText ?? ''));
      if (!parsed) return false;
      if (parsed.receipts?.[0]?.subtopicId !== subtopicC) return false;
      ttlPayload = parsed;
      return true;
    }, 9000);
    expect(ttlPayload!.count).toBe(1);
    await waitForCondition(() => {
      const mailbox = readMailbox(dataDir, runId, 'manager');
      const cMail = mailbox.find((mail) => {
        if (!String(mail.subject ?? '').startsWith('sidera_receipt:')) return false;
        const receipt = JSON.parse(String(mail.body)) as Record<string, any>;
        return receipt.subtopicId === subtopicC;
      });
      return cMail?.status === 'settled';
    });

    // While a human turn is running on the manager chat, receipts stay held then auto-flush on idle.
    const humanTurn = await app.inject({
      method: 'POST',
      url: `/api/chats/${managerChatId}/messages`,
      payload: { text: '[step2b-human-manager] human talking to manager' }
    });
    expect(humanTurn.statusCode).toBe(202);
    await runtime.waitForBarrier('step2b-human-barrier', 6000);
    const ledgerBeforeHumanHold = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;
    const subtopicD = await createSubtopic('Hold D');
    await dispatchCoder(subtopicD, '[step2b-hold-coder-d] human held worker');
    await waitSubtopicCompleted(subtopicD);
    let heldInbox: Record<string, any> = {};
    await waitForCondition(async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
      });
      heldInbox = response.json() as Record<string, any>;
      return heldInbox.count >= 1;
    });
    expect(heldInbox).toMatchObject({
      held: true,
      managerRunning: true,
      count: 1
    });
    expect(heldInbox.items[0]).toMatchObject({ subtopicId: subtopicD });
    const ledgerStillHeld = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;
    expect(ledgerStillHeld).toBe(ledgerBeforeHumanHold);

    runtime.releaseBarrier('step2b-human-barrier');
    let humanIdlePayload: Record<string, any> | null = null;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      const ledger = detail.json().ledger as Array<Record<string, any>>;
      if (detail.json().running || ledger.length <= ledgerBeforeHumanHold + 1) return false;
      const parsed = extractWakeupPayload(String(ledger[ledger.length - 1]?.userText ?? ''));
      if (!parsed) return false;
      if (parsed.receipts?.[0]?.subtopicId !== subtopicD) return false;
      humanIdlePayload = parsed;
      return true;
    }, 9000);
    expect(humanIdlePayload!.count).toBe(1);
    const finalInbox = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(managerChatId)}`
    });
    expect(finalInbox.json().count).toBe(0);
  }, 40_000);

  it('mirrors awaiting_plan and awaiting_merge DecisionGates pending -> resolved in L3 state.json', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-gate-repo-');
    const { server, app, dataDir } = await startServer({ wakeupQuietWindowMs: 40 });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Step 2B Gate Space',
        projectPath: repoDir,
        autonomyMode: 'plan_then_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    expect(managerRes.statusCode).toBe(200);
    const managerChatId = managerRes.json().chatId as string;
    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;

    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'Gate Plan Demand', goal: '验证计划门禁' }
    });
    expect(demandRes.statusCode).toBe(200);
    const demandId = demandRes.json().demandId as string;
    expect(demandRes.json().demand.status).toBe('awaiting_plan');

    const openPlanGate = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: cliHeaders,
      payload: { asChatId: managerChatId, spaceId, demandId, kind: 'awaiting_plan' }
    });
    expect(openPlanGate.statusCode).toBe(200);
    const statePlanPending = readRunState(dataDir, runId);
    const planGate = (Object.values(statePlanPending.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.status === 'pending' &&
        gate.metadata?.demandId === demandId &&
        gate.metadata?.gateType === 'awaiting_plan'
    );
    expect(planGate).toMatchObject({ kind: 'approval', status: 'pending' });

    const approvePlan = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(approvePlan.statusCode).toBe(200);
    expect(approvePlan.json().demand.status).toBe('in_progress');
    const statePlanResolved = readRunState(dataDir, runId);
    expect(
      (Object.values(statePlanResolved.gates ?? {}) as Array<Record<string, any>>).find(
        (gate) => gate.gateId === planGate!.gateId
      )
    ).toMatchObject({ status: 'resolved', resolvedBy: 'human' });

    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'Gate Merge Subtopic' }
    });
    expect(subtopicRes.statusCode).toBe(200);
    const openMergeGate = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: cliHeaders,
      payload: { asChatId: managerChatId, spaceId, demandId, kind: 'awaiting_merge' }
    });
    expect(openMergeGate.statusCode).toBe(200);
    const stateMergePending = readRunState(dataDir, runId);
    const mergeGate = (Object.values(stateMergePending.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.status === 'pending' &&
        gate.metadata?.demandId === demandId &&
        gate.metadata?.gateType === 'awaiting_merge'
    );
    expect(mergeGate).toMatchObject({ kind: 'review', status: 'pending' });

    const approveMerge = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve', archiveOnly: true }
    });
    expect(approveMerge.statusCode).toBe(200);
    expect(approveMerge.json().demand.status).toBe('archived');
    const stateMergeResolved = readRunState(dataDir, runId);
    expect(
      (Object.values(stateMergeResolved.gates ?? {}) as Array<Record<string, any>>).find(
        (gate) => gate.gateId === mergeGate!.gateId
      )
    ).toMatchObject({ status: 'resolved', resolvedBy: 'human' });
  }, 30_000);

  it('CR-01: preserves uncommitted worktree files when git checkpoint fails before merge', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-cr01-repo-');
    const { server, app, dataDir } = await startServer({ wakeupQuietWindowMs: 40 });
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'CR01 Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    const managerChatId = managerRes.json().chatId as string;
    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'CR01 Demand', goal: 'protect dirty files' }
    });
    const demandId = demandRes.json().demandId as string;
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false;
    });
    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'CR01 Dirty Worktree' }
    });
    const subtopicId = subtopicRes.json().subtopicId as string;
    const worktreePath = subtopicRes.json().worktreePath as string;
    const dirtyFile = path.join(worktreePath, 'dirty-uncommitted.txt');
    writeFile(dirtyFile, 'must survive failed checkpoint\n');

    const gitDirRaw = execFileSync('git', ['-C', worktreePath, 'rev-parse', '--git-dir'], {
      encoding: 'utf8'
    }).trim();
    const gitDir = path.resolve(worktreePath, gitDirRaw);
    const lockFile = path.join(gitDir, 'index.lock');
    writeFile(lockFile, 'locked\n');

    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;
    const openGate = await app.inject({
      method: 'POST',
      url: '/api/cli/demand/open-gate',
      headers: cliHeaders,
      payload: { asChatId: managerChatId, spaceId, demandId, kind: 'awaiting_merge' }
    });
    expect(openGate.statusCode).toBe(200);
    const resolve = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(resolve.statusCode).toBe(409);
    expect(resolve.json().error).toBe('merge_conflict');
    expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
    expect(fs.existsSync(dirtyFile)).toBe(true);
    expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('must survive failed checkpoint\n');
    const state = readRunState(dataDir, runId);
    const gate = (Object.values(state.gates ?? {}) as Array<Record<string, any>>).find(
      (entry) =>
        entry.metadata?.demandId === demandId && entry.metadata?.gateType === 'awaiting_merge'
    );
    expect(gate).toMatchObject({ status: 'pending' });
    expect(readEvents(dataDir, runId).some((event) => event.kind === 'workspace_merged')).toBe(
      false
    );
    expect(subtopicId.length).toBeGreaterThan(0);
  }, 30_000);

  it('CR-02: reactivates dirty archived/restarted anchors and locks same-profile concurrent dispatch', async () => {
    // ① Dirty archive preserves worktree and subsequent dispatch succeeds.
    {
      const { repoDir } = createTempGitRepo('sdr-step2b-cr02-dirty-repo-');
      const fakeRuntime = createFakeRuntime({
        turns: [{ matchText: '[cr02-dirty]', replyText: 'dirty archive dispatch done' }]
      });
      const { app } = await startServer({ fakeRuntime, wakeupQuietWindowMs: 40 });
      const spaceRes = await app.inject({
        method: 'POST',
        url: '/api/task-spaces',
        payload: { title: 'CR02 Dirty Space', projectPath: repoDir, autonomyMode: 'auto_until_merge_gate' }
      });
      const spaceId = spaceRes.json().spaceId as string;
      const managerRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/open-manager`
      });
      const managerChatId = managerRes.json().chatId as string;
      const demandRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/demands`,
        payload: { destination: 'manager', title: 'CR02 Dirty Demand' }
      });
      const demandId = demandRes.json().demandId as string;
      await waitForCondition(async () => {
        const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
        return detail.json().running === false;
      });
      const subtopicRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: { demandId, title: 'CR02 Dirty Subtopic' }
      });
      const subtopicId = subtopicRes.json().subtopicId as string;
      const branch = subtopicRes.json().branch as string;
      const worktreePath = subtopicRes.json().worktreePath as string;
      const dirtyFile = path.join(worktreePath, 'dirty-archive.txt');
      writeFile(dirtyFile, 'keep dirty worktree\n');
      const archiveRes = await app.inject({
        method: 'POST',
        url: '/api/cli/worktrees/archive-branch',
        payload: { project: repoDir, branch, releaseWorktree: true }
      });
      expect(archiveRes.statusCode).toBe(200);
      expect(archiveRes.json().data).toMatchObject({
        worktreeReleased: false,
        releaseSkipReason: 'worktree_dirty'
      });
      const dispatchRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt: '[cr02-dirty] dispatch after dirty archive' }
      });
      expect(dispatchRes.statusCode).toBe(202);
      await waitForCondition(async () => {
        const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
        const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
          (entry) => entry.subtopicId === subtopicId
        );
        return subtopic?.sessions?.coder?.status === 'completed';
      });
      expect(fs.existsSync(dirtyFile)).toBe(true);
      expect(fs.readFileSync(dirtyFile, 'utf8')).toBe('keep dirty worktree\n');
    }

    // ② Cold restart preserves clean active subtopic worktree and allows dispatch.
    {
      const { repoDir } = createTempGitRepo('sdr-step2b-cr02-restart-repo-');
      const first = await startServer({
        fakeRuntime: createFakeRuntime(),
        wakeupQuietWindowMs: 40
      });
      const spaceRes = await first.app.inject({
        method: 'POST',
        url: '/api/task-spaces',
        payload: { title: 'CR02 Restart Space', projectPath: repoDir, autonomyMode: 'auto_until_merge_gate' }
      });
      const spaceId = spaceRes.json().spaceId as string;
      const runId = spaceRes.json().space.runId as string;
      const managerRes = await first.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/open-manager`
      });
      const managerChatId = managerRes.json().chatId as string;
      const demandRes = await first.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/demands`,
        payload: { destination: 'manager', title: 'CR02 Restart Demand' }
      });
      const demandId = demandRes.json().demandId as string;
      await waitForCondition(async () => {
        const detail = await first.app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
        return detail.json().running === false;
      });
      const subtopicRes = await first.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: { demandId, title: 'CR02 Restart Subtopic' }
      });
      const subtopicId = subtopicRes.json().subtopicId as string;
      const branch = subtopicRes.json().branch as string;
      const worktreePath = subtopicRes.json().worktreePath as string;
      expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
      await first.server.close();

      const second = await startServer({
        dataDir: first.dataDir,
        fakeRuntime: createFakeRuntime({
          turns: [{ matchText: '[cr02-restart]', replyText: 'restart dispatch done' }]
        }),
        wakeupQuietWindowMs: 40
      });
      const reopened = await second.app.inject({
        method: 'GET',
        url: `/api/task-spaces/${spaceId}`
      });
      expect(reopened.statusCode).toBe(200);
      expect(fs.existsSync(path.join(worktreePath, '.git'))).toBe(true);
      const state = readRunState(first.dataDir, runId);
      const anchorLease = (Object.values(state.workspaceLeases ?? {}) as Array<Record<string, any>>).find(
        (lease) => lease.branchName === branch && lease.ownerId === subtopicId
      );
      expect(anchorLease).toMatchObject({ status: 'active' });
      const dispatchRes = await second.app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt: '[cr02-restart] continue after restart' }
      });
      expect(dispatchRes.statusCode).toBe(202);
      await waitForCondition(async () => {
        const snapshot = await second.app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
        const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
          (entry) => entry.subtopicId === subtopicId
        );
        return subtopic?.sessions?.coder?.status === 'completed';
      });
    }

    // ③ Same-profile concurrent dispatch is rejected by the unique L3 dispatch ownerId.
    {
      const { repoDir } = createTempGitRepo('sdr-step2b-cr02-lock-repo-');
      const fakeRuntime = createFakeRuntime({
        turns: [
          {
            matchText: '[cr02-concurrent]',
            barrierId: 'cr02-concurrent-barrier',
            replyText: 'concurrent done'
          }
        ]
      });
      const { server, app, dataDir } = await startServer({ fakeRuntime, wakeupQuietWindowMs: 40 });
      const spaceRes = await app.inject({
        method: 'POST',
        url: '/api/task-spaces',
        payload: { title: 'CR02 Lock Space', projectPath: repoDir, autonomyMode: 'auto_until_merge_gate' }
      });
      const spaceId = spaceRes.json().spaceId as string;
      const runId = spaceRes.json().space.runId as string;
      const managerRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/open-manager`
      });
      const managerChatId = managerRes.json().chatId as string;
      const demandRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/demands`,
        payload: { destination: 'manager', title: 'CR02 Lock Demand' }
      });
      const demandId = demandRes.json().demandId as string;
      await waitForCondition(async () => {
        const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
        return detail.json().running === false;
      });
      const subtopicRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: { demandId, title: 'CR02 Lock Subtopic' }
      });
      const subtopicId = subtopicRes.json().subtopicId as string;
      const firstDispatch = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt: '[cr02-concurrent] first' }
      });
      expect(firstDispatch.statusCode).toBe(202);
      const coderChatId = firstDispatch.json().chatId as string;
      await fakeRuntime.waitForBarrier('cr02-concurrent-barrier', 6000);
      // Simulate the pre-beginExternalTurn window where runtimeStatus has not flipped yet.
      server.composition.runtimeStatus.markRunning(coderChatId, false);
      const secondDispatch = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
        payload: { profileId: 'coder', prompt: '[cr02-concurrent] second' }
      });
      expect(secondDispatch.statusCode).toBe(409);
      expect(secondDispatch.json().error).toBe('subtopic_write_locked');
      fakeRuntime.releaseBarrier('cr02-concurrent-barrier');
      await waitForCondition(async () => {
        const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
        const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
          (entry) => entry.subtopicId === subtopicId
        );
        return subtopic?.sessions?.coder?.status === 'completed';
      });
      const state = readRunState(dataDir, runId);
      const coderLeases = (Object.values(state.workspaceLeases ?? {}) as Array<Record<string, any>>).filter(
        (lease) => String(lease.ownerId ?? '').startsWith(`dispatch:${subtopicId}:coder:`)
      );
      expect(coderLeases).toHaveLength(1);
    }
  }, 40_000);

  it('CR-03: mirrors built-in demand gates without spurious L3 wake turns and keeps worker_ask single-turn', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-cr03-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: 'CR03 Plan Demand', replyText: 'plan demand created reply' },
        { matchText: 'CR03 Plan Demand', replyText: 'plan approved reply' },
        { matchText: '[cr03-ask]', replyText: 'cr03 initial worker done' },
        { matchText: 'Choose A', replyText: 'cr03 reply worker done' }
      ]
    });
    const { server, app, dataDir } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40
    });
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'CR03 Space',
        projectPath: repoDir,
        autonomyMode: 'plan_then_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    const managerChatId = managerRes.json().chatId as string;
    const demandRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'CR03 Plan Demand', goal: 'CR03 plan goal' }
    });
    expect(demandRes.statusCode).toBe(200);
    const demandId = demandRes.json().demandId as string;
    expect(demandRes.json().demand.status).toBe('awaiting_plan');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false && detail.json().state.turnCount >= 1;
    });
    const statePlanPending = readRunState(dataDir, runId);
    const planGate = (Object.values(statePlanPending.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.status === 'pending' &&
        gate.kind === 'approval' &&
        gate.metadata?.demandId === demandId &&
        gate.metadata?.gateType === 'awaiting_plan'
    );
    expect(planGate).toBeTruthy();
    const managerBeforeApprove = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` })
    ).json().ledger.length as number;
    const approvePlan = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'approve' }
    });
    expect(approvePlan.statusCode).toBe(200);
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return (
        detail.json().running === false &&
        (detail.json().ledger.length as number) === managerBeforeApprove + 1
      );
    }, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const managerAfterApprove = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(managerAfterApprove.json().ledger).toHaveLength(managerBeforeApprove + 1);
    expect(JSON.stringify(managerAfterApprove.json().ledger)).not.toContain('# Orchestration Wake');
    const statePlanResolved = readRunState(dataDir, runId);
    expect(
      (Object.values(statePlanResolved.gates ?? {}) as Array<Record<string, any>>).find(
        (gate) => gate.gateId === planGate!.gateId
      )
    ).toMatchObject({ status: 'resolved', resolvedBy: 'human' });

    // Suppress manager wakeups while testing the worker_ask single leased turn.
    await app.inject({
      method: 'POST',
      url: '/api/task-spaces/presence',
      payload: { chatId: managerChatId, active: true, reason: 'typing' }
    });
    const subtopicRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics`,
      payload: { demandId, title: 'CR03 Ask Subtopic' }
    });
    const subtopicId = subtopicRes.json().subtopicId as string;
    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/subtopics/${subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[cr03-ask] initial work' }
    });
    expect(dispatchRes.statusCode).toBe(202);
    const coderChatId = dispatchRes.json().chatId as string;
    await waitForCondition(async () => {
      const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
      const subtopic = (snapshot.json().subtopics as Array<Record<string, any>>).find(
        (entry) => entry.subtopicId === subtopicId
      );
      return subtopic?.sessions?.coder?.status === 'completed';
    });
    const cliHeaders = { 'x-sidera-cli-token': server.composition.cliToken } as const;
    const askRes = await app.inject({
      method: 'POST',
      url: '/api/cli/dispatch/ask',
      headers: cliHeaders,
      payload: {
        asChatId: coderChatId,
        spaceId,
        subtopicId,
        question: 'CR03 question?',
        options: ['A', 'B']
      }
    });
    expect(askRes.statusCode).toBe(200);
    const askId = askRes.json().askId as string;
    const stateAskPending = readRunState(dataDir, runId);
    const askGate = (Object.values(stateAskPending.gates ?? {}) as Array<Record<string, any>>).find(
      (gate) =>
        gate.status === 'pending' &&
        gate.kind === 'clarification' &&
        gate.metadata?.demandId === demandId &&
        gate.metadata?.gateType === 'worker_ask'
    );
    expect(askGate).toBeTruthy();
    expect(askGate!.requestedBySeatId).toBeUndefined();
    expect(askGate!.metadata?.requestedBySeatId).toBe(`peer:${subtopicId}:coder`);

    const replyRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands/${demandId}/resolve-gate`,
      payload: { decision: 'reply', reply: 'Choose A', askId }
    });
    expect(replyRes.statusCode).toBe(200);
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${coderChatId}` });
      return detail.json().running === false && detail.json().state.turnCount >= 2;
    }, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const coderDetail = await app.inject({ method: 'GET', url: `/api/chats/${coderChatId}` });
    expect(coderDetail.json().state.turnCount).toBe(2);
    expect(coderDetail.json().ledger).toHaveLength(2);
    expect(JSON.stringify(coderDetail.json().ledger)).not.toContain('# Orchestration Wake');
    expect(fakeRuntime.getPrompts().filter((prompt) => prompt.includes('Choose A'))).toHaveLength(1);
    const stateAskResolved = readRunState(dataDir, runId);
    expect(
      (Object.values(stateAskResolved.gates ?? {}) as Array<Record<string, any>>).find(
        (gate) => gate.gateId === askGate!.gateId
      )
    ).toMatchObject({ status: 'resolved', resolvedBy: 'human' });
    const coderLeases = (Object.values(stateAskResolved.workspaceLeases ?? {}) as Array<
      Record<string, any>
    >).filter((lease) => String(lease.ownerId ?? '').startsWith(`dispatch:${subtopicId}:coder:`));
    expect(coderLeases).toHaveLength(2);
  }, 30_000);

  it('CR-04: routes enqueue_if_busy bound-session wake to L2 enqueue without fake idle/terminal records', async () => {
    const { repoDir } = createTempGitRepo('sdr-step2b-cr04-repo-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        {
          matchText: '[cr04-human]',
          replyText: 'cr04 human reply',
          barrierId: 'cr04-human-barrier'
        },
        { matchText: 'CR04 enqueue wake while busy', replyText: 'cr04 queued wake done' }
      ]
    });
    const { server, app } = await startServer({
      fakeRuntime,
      actorHost: createFakeActorHost(),
      wakeupQuietWindowMs: 40
    });
    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'CR04 Space',
        projectPath: repoDir,
        autonomyMode: 'auto_until_merge_gate'
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().spaceId as string;
    const runId = spaceRes.json().space.runId as string;
    const managerRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/open-manager`
    });
    const managerChatId = managerRes.json().chatId as string;
    await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/demands`,
      payload: { destination: 'manager', title: 'CR04 Demand' }
    });
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      return detail.json().running === false && detail.json().state.turnCount >= 1;
    });
    const recordsBefore = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}/records?limit=1000`
    });
    const terminalBefore = (
      recordsBefore.json().data.records as Array<Record<string, any>>
    ).filter((record) => record.kind === 'terminal').length;

    const humanTurn = await app.inject({
      method: 'POST',
      url: `/api/chats/${managerChatId}/messages`,
      payload: { text: '[cr04-human] busy human turn' }
    });
    expect(humanTurn.statusCode).toBe(202);
    await fakeRuntime.waitForBarrier('cr04-human-barrier', 6000);

    const run = await server.composition.hub.openRun(runId);
    await run.seats.setHold('manager', false);
    const wakeResult = await run.wakeSeat('manager', {
      prompt: 'CR04 enqueue wake while busy'
    });
    expect(wakeResult).toMatchObject({ outcome: 'queued' });

    await waitForCondition(async () => {
      const inputsRes = await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/inputs`
      });
      const rows = inputsRes.json().data as Array<Record<string, any>>;
      return rows.some(
        (row) => row.text === 'CR04 enqueue wake while busy' && row.status === 'queued'
      );
    });
    const inputsDuringBusy = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}/inputs` })
    ).json().data as Array<Record<string, any>>;
    expect(
      inputsDuringBusy.filter((row) => row.text === 'CR04 enqueue wake while busy')
    ).toHaveLength(1);
    const recordsDuringBusy = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/records?limit=1000`
      })
    ).json().data.records as Array<Record<string, any>>;
    expect(recordsDuringBusy.filter((record) => record.kind === 'terminal')).toHaveLength(
      terminalBefore
    );
    const chatDuringBusy = await app.inject({
      method: 'GET',
      url: `/api/chats/${managerChatId}`
    });
    expect(chatDuringBusy.json().running).toBe(true);

    fakeRuntime.releaseBarrier('cr04-human-barrier');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
      if (detail.json().running || detail.json().state.turnCount < 2) return false;
      const inputsRes = await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/inputs`
      });
      const rows = inputsRes.json().data as Array<Record<string, any>>;
      return rows.some(
        (row) => row.text === 'CR04 enqueue wake while busy' && row.status === 'succeeded'
      );
    }, 8000);
    expect(
      fakeRuntime
        .getPrompts()
        .filter((prompt) => prompt === 'CR04 enqueue wake while busy')
    ).toHaveLength(1);
    const finalInputs = (
      await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}/inputs` })
    ).json().data as Array<Record<string, any>>;
    expect(
      finalInputs.filter((row) => row.text === 'CR04 enqueue wake while busy')
    ).toHaveLength(1);
    const finalRecords = (
      await app.inject({
        method: 'GET',
        url: `/api/chats/${managerChatId}/records?limit=1000`
      })
    ).json().data.records as Array<Record<string, any>>;
    expect(
      finalRecords.some(
        (record) =>
          record.kind === 'reply.delta' && record.data?.delta === 'cr04 queued wake done'
      )
    ).toBe(true);
  }, 30_000);

  it('CR-05: isolates in-flight receipt mail ids per Task Space across concurrent wakeups', async () => {
    const { repoDir: repoA } = createTempGitRepo('sdr-step2b-cr05-repo-a-');
    const { repoDir: repoB } = createTempGitRepo('sdr-step2b-cr05-repo-b-');
    const fakeRuntime = createFakeRuntime({
      turns: [
        { matchText: '[cr05-a]', replyText: 'CR05 A worker done' },
        { matchText: '[cr05-b]', replyText: 'CR05 B worker done' },
        {
          matchText: 'CR05 A worker done',
          replyText: 'cr05 A wake done',
          barrierId: 'cr05-wake-a'
        },
        {
          matchText: 'CR05 B worker done',
          replyText: 'cr05 B wake done',
          barrierId: 'cr05-wake-b'
        }
      ]
    });
    const { app, dataDir, fakeRuntime: runtime } = await startServer({
      fakeRuntime,
      wakeupQuietWindowMs: 40
    });
    const setupSpace = async (label: string, projectPath: string) => {
      const spaceRes = await app.inject({
        method: 'POST',
        url: '/api/task-spaces',
        payload: {
          title: `CR05 ${label} Space`,
          projectPath,
          autonomyMode: 'auto_until_merge_gate'
        }
      });
      expect(spaceRes.statusCode).toBe(201);
      const spaceId = spaceRes.json().spaceId as string;
      const runId = spaceRes.json().space.runId as string;
      const managerRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/open-manager`
      });
      const managerChatId = managerRes.json().chatId as string;
      const demandRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/demands`,
        payload: { destination: 'manager', title: `CR05 ${label} Demand` }
      });
      const demandId = demandRes.json().demandId as string;
      await waitForCondition(async () => {
        const detail = await app.inject({ method: 'GET', url: `/api/chats/${managerChatId}` });
        return detail.json().running === false;
      });
      const subtopicRes = await app.inject({
        method: 'POST',
        url: `/api/task-spaces/${spaceId}/subtopics`,
        payload: { demandId, title: `CR05 ${label} Subtopic` }
      });
      return {
        spaceId,
        runId,
        managerChatId,
        subtopicId: subtopicRes.json().subtopicId as string
      };
    };
    const a = await setupSpace('A', repoA);
    const b = await setupSpace('B', repoB);
    const dispatchA = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${a.spaceId}/subtopics/${a.subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[cr05-a] run' }
    });
    expect(dispatchA.statusCode).toBe(202);
    const dispatchB = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${b.spaceId}/subtopics/${b.subtopicId}/dispatch`,
      payload: { profileId: 'coder', prompt: '[cr05-b] run' }
    });
    expect(dispatchB.statusCode).toBe(202);
    await runtime.waitForBarrier('cr05-wake-a', 6000);
    await runtime.waitForBarrier('cr05-wake-b', 6000);

    const mailboxA = readMailbox(dataDir, a.runId, 'manager');
    const mailboxB = readMailbox(dataDir, b.runId, 'manager');
    expect(
      mailboxA.filter(
        (mail) =>
          mail.status === 'active' && String(mail.subject ?? '').startsWith('sidera_receipt:')
      )
    ).toHaveLength(1);
    expect(
      mailboxB.filter(
        (mail) =>
          mail.status === 'active' && String(mail.subject ?? '').startsWith('sidera_receipt:')
      )
    ).toHaveLength(1);

    runtime.releaseBarrier('cr05-wake-a');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${a.managerChatId}` });
      if (detail.json().running) return false;
      const mailbox = readMailbox(dataDir, a.runId, 'manager');
      return mailbox.some(
        (mail) =>
          String(mail.subject ?? '').startsWith('sidera_receipt:') && mail.status === 'settled'
      );
    }, 6000);
    const bStillRunning = await app.inject({
      method: 'GET',
      url: `/api/chats/${b.managerChatId}`
    });
    expect(bStillRunning.json().running).toBe(true);
    const inboxBWhileACompleted = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(b.managerChatId)}`
    });
    expect(inboxBWhileACompleted.json()).toMatchObject({
      managerRunning: true,
      count: 0
    });

    runtime.releaseBarrier('cr05-wake-b');
    await waitForCondition(async () => {
      const detail = await app.inject({ method: 'GET', url: `/api/chats/${b.managerChatId}` });
      if (detail.json().running) return false;
      const mailbox = readMailbox(dataDir, b.runId, 'manager');
      return mailbox.some(
        (mail) =>
          String(mail.subject ?? '').startsWith('sidera_receipt:') && mail.status === 'settled'
      );
    }, 6000);
    const inboxBAfter = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/inbox?chatId=${encodeURIComponent(b.managerChatId)}`
    });
    expect(inboxBAfter.json().count).toBe(0);
    const detailB = await app.inject({ method: 'GET', url: `/api/chats/${b.managerChatId}` });
    const ledgerB = detailB.json().ledger as Array<Record<string, any>>;
    const wakePayloadB = extractWakeupPayload(String(ledgerB[ledgerB.length - 1]?.userText ?? ''));
    expect(wakePayloadB?.count).toBe(1);
  }, 30_000);
});

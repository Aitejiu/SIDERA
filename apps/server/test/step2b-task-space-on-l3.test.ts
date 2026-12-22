import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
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
}) {
  const dataDir = makeTempDir('sdr-step2b-data-');
  const defaultWorkspaceCwd = makeTempDir('sdr-step2b-cwd-');
  const fakeRuntime = options.fakeRuntime ?? createFakeRuntime();
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: fakeRuntime,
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
});

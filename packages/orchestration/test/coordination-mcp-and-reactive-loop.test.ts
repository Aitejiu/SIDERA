import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import {
  OrchestrationConflictError,
  OrchestrationError,
  createFakeActorHost,
  createL2ActorHost,
  createOrchestrationHub,
  type ActorTurnRequest,
  type OrchestrationEvent,
  type OrchestrationRun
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

function initGitRepo(prefix: string): string {
  const repoDir = makeTempDir(prefix);
  git(repoDir, ['init']);
  fs.writeFileSync(path.join(repoDir, 'README.txt'), 'initial\n');
  git(repoDir, ['add', 'README.txt']);
  git(repoDir, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'init'
  ]);
  return repoDir;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mcpPostRaw(
  url: string,
  token: string,
  body: Record<string, unknown>
): Promise<{ readonly status: number; readonly headers: Headers; readonly json: Record<string, any> | null; readonly text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  let json: Record<string, any> | null = null;
  try {
    json = text.length > 0 ? (JSON.parse(text) as Record<string, any>) : null;
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, json, text };
}

async function mcpToolCallConfig(
  config: { readonly transport: string; readonly url?: string; readonly headers?: Readonly<Record<string, string>> },
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean; readonly json: any }> {
  if (config.transport !== 'http' || !config.url) {
    throw new Error('Expected HTTP MCP server config');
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
  const text = json?.result?.content?.[0]?.text ?? '';
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return {
    status: response.status,
    text,
    isError: json?.result?.isError === true,
    json: parsed
  };
}

async function mcpToolCallFromRequest(
  request: ActorTurnRequest,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean; readonly json: any }> {
  const config = request.mcpServers?.[0];
  if (!config) throw new Error('Actor request missing mcpServers');
  return mcpToolCallConfig(config, name, args);
}

async function mcpToolCallRun(
  run: OrchestrationRun,
  seatId: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean; readonly json: any }> {
  const config = run.getSeatMcpConfig(seatId);
  if (!config) throw new Error(`No MCP config for seat ${seatId}`);
  return mcpToolCallConfig(config, name, args);
}

describe('L3-B coordination MCP server security and authority', () => {
  it('authenticates every HTTP method, enforces token identity, dispatch ownership, self-review ban, and AuthorityPolicy', async () => {
    const dataDir = makeTempDir('sdr-l3b-mcp-sec-');
    const cwd = makeTempDir('sdr-l3b-mcp-cwd-');
    const actorHost = createFakeActorHost();
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'sec-run', objective: 'Security', defaultCwd: cwd });
    await run.seats.registerSeat({
      seatId: 'seatA',
      name: 'Seat A',
      runtimeId: 'codex',
      onHold: true
    });
    await run.seats.registerSeat({
      seatId: 'seatB',
      name: 'Seat B',
      runtimeId: 'codex',
      onHold: true
    });
    await run.seats.registerSeat({
      seatId: 'restricted',
      name: 'Restricted',
      runtimeId: 'codex',
      onHold: true,
      authority: { allowedTools: ['orch_list_seats'] }
    });
    await run.seats.registerSeat({
      seatId: 'noMail',
      name: 'No Mail',
      runtimeId: 'codex',
      onHold: true,
      authority: { canSendMail: false }
    });
    const events: OrchestrationEvent[] = [];
    run.events((event) => events.push(event));
    await run.start();
    const url = run.getMcpServerUrl()!;
    const tokenA = run.getSeatMcpConfig('seatA')!.transport === 'http'
      ? run.getSeatMcpConfig('seatA')!.headers!.Authorization!.slice('Bearer '.length)
      : '';
    const tokenB = run.getSeatMcpConfig('seatB')!.transport === 'http'
      ? run.getSeatMcpConfig('seatB')!.headers!.Authorization!.slice('Bearer '.length)
      : '';

    for (const method of ['GET', 'DELETE', 'POST']) {
      const response = await fetch(url, { method });
      expect(response.status).toBe(401);
    }
    const wrongToken = await mcpPostRaw(url, 'wrong-token', {
      jsonrpc: '2.0',
      id: 1,
      method: 'ping'
    });
    expect(wrongToken.status).toBe(401);

    const getAuthed = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    expect(getAuthed.status).toBe(405);
    const deleteAuthed = await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    expect(deleteAuthed.status).toBe(204);

    const invalidJson = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: '{bad-json'
    });
    expect(invalidJson.status).toBe(400);
    const invalidBody = (await invalidJson.json()) as Record<string, any>;
    expect(invalidBody.error?.code).toBe(-32700);

    const notification = await mcpPostRaw(url, tokenA, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    });
    expect(notification.status).toBe(202);

    const ping = await mcpPostRaw(url, tokenA, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(ping.status).toBe(200);
    expect(ping.json?.result).toEqual({});

    const init = await mcpPostRaw(url, tokenA, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {}
    });
    expect(init.status).toBe(200);
    expect(init.json?.result?.protocolVersion).toBe('2024-11-05');
    expect(init.json?.result?.capabilities).toEqual({ tools: {} });
    expect(init.json?.result?.serverInfo).toEqual({
      name: 'sidera_orchestration',
      version: '0.2.0'
    });
    expect(init.json?.result?.instructions).toBe(
      'Closed-world SIDERA L3 orchestration bus tools authenticated for this seat.'
    );
    expect(init.headers.get('mcp-session-id')).toBeTruthy();

    const list = await mcpPostRaw(url, tokenA, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
      params: {}
    });
    const listedTools = list.json?.result?.tools as Array<{
      name: string;
      annotations?: unknown;
    }>;
    expect(listedTools.map((tool) => tool.name).sort()).toEqual(
      [
        'orch_list_seats',
        'orch_send_mail',
        'orch_read_inbox',
        'orch_post_channel',
        'orch_read_channel',
        'orch_task_list',
        'orch_task_create',
        'orch_task_claim',
        'orch_task_report',
        'orch_task_review',
        'orch_blackboard_read',
        'orch_blackboard_write',
        'orch_open_gate'
      ].sort()
    );
    for (const tool of listedTools) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false
      });
    }

    const unknownMethod = await mcpPostRaw(url, tokenA, {
      jsonrpc: '2.0',
      id: 4,
      method: 'unknown/method'
    });
    expect(unknownMethod.json?.error?.code).toBe(-32601);

    const tooLarge = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
      body: 'x'.repeat(4 * 1024 * 1024 + 1)
    });
    expect(tooLarge.status).toBe(413);

    const impersonation = await mcpToolCallRun(run, 'seatA', 'orch_send_mail', {
      fromSeatId: 'seatB',
      toSeatId: 'seatB',
      act: 'inform',
      subject: 'Impersonation check',
      body: 'hello'
    });
    expect(impersonation.isError).toBe(false);
    expect(impersonation.json?.message?.fromSeatId).toBe('seatA');
    const allMessages = await run.bus.listMessages();
    expect(allMessages.find((message) => message.subject === 'Impersonation check')?.fromSeatId).toBe(
      'seatA'
    );

    await run.tasks.createTask({ taskId: 'task-b', title: 'Seat B task', spec: 'Spec' });
    const dispatchB = await run.tasks.claimTask({ taskId: 'task-b', seatId: 'seatB' });
    const hijack = await mcpToolCallRun(run, 'seatA', 'orch_task_report', {
      dispatchId: dispatchB.dispatchId,
      leaseEpoch: dispatchB.leaseEpoch,
      outcome: 'completed',
      summary: 'hijacked'
    });
    expect(hijack.isError).toBe(true);
    expect(hijack.text).toContain('Authority denied');
    expect((await run.tasks.getDispatch(dispatchB.dispatchId))?.status).toBe('active');
    expect((await run.tasks.getTask('task-b'))?.status).toBe('in_progress');

    await run.tasks.createTask({
      taskId: 'task-review',
      title: 'Self review',
      spec: 'Must not self approve',
      requiresReview: true
    });
    const dispatchA = await run.tasks.claimTask({ taskId: 'task-review', seatId: 'seatA' });
    const reported = await mcpToolCallRun(run, 'seatA', 'orch_task_report', {
      dispatchId: dispatchA.dispatchId,
      leaseEpoch: dispatchA.leaseEpoch,
      outcome: 'in_review',
      summary: 'ready for review'
    });
    expect(reported.isError).toBe(false);
    expect((await run.tasks.getTask('task-review'))?.status).toBe('in_review');
    const selfReview = await mcpToolCallRun(run, 'seatA', 'orch_task_review', {
      taskId: 'task-review',
      decision: 'accept',
      summary: 'self approve'
    });
    expect(selfReview.isError).toBe(true);
    expect(selfReview.text).toContain('cannot review its own');
    expect((await run.tasks.getTask('task-review'))?.status).toBe('in_review');

    const restricted = await mcpToolCallRun(run, 'restricted', 'orch_send_mail', {
      toSeatId: 'seatA',
      act: 'inform',
      subject: 'Denied',
      body: 'nope'
    });
    expect(restricted.isError).toBe(true);
    expect(restricted.text).toContain('Authority denied');
    const noMail = await mcpToolCallRun(run, 'noMail', 'orch_send_mail', {
      toSeatId: 'seatA',
      act: 'inform',
      subject: 'Denied 2',
      body: 'nope'
    });
    expect(noMail.isError).toBe(true);
    expect(
      events.some(
        (event) =>
          event.kind === 'authority_denied' &&
          event.payload?.seatId === 'restricted' &&
          event.payload?.toolName === 'orch_send_mail'
      )
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.kind === 'authority_denied' &&
          event.payload?.seatId === 'noMail' &&
          event.payload?.toolName === 'orch_send_mail'
      )
    ).toBe(true);

    const directMail = await run.bus.sendMail({
      fromSeatId: 'seatB',
      toSeatId: 'seatA',
      act: 'inform',
      subject: 'For A only',
      body: 'private'
    });
    const crossRead = await mcpToolCallRun(run, 'seatB', 'orch_read_inbox', {
      messageId: directMail.message.messageId
    });
    expect(crossRead.isError).toBe(true);

    await run.tasks.createTask({
      taskId: 'task-assigned-b',
      title: 'Assigned to Seat B',
      spec: 'Only Seat B may claim',
      assigneeSeatId: 'seatB'
    });
    const claimHijack = await mcpToolCallRun(run, 'seatA', 'orch_task_claim', {
      taskId: 'task-assigned-b'
    });
    expect(claimHijack.isError).toBe(true);
    expect(claimHijack.text).toContain('Authority denied');
    expect((await run.tasks.getTask('task-assigned-b'))?.status).toBe('ready');
    expect(await run.tasks.listDispatches('task-assigned-b')).toEqual([]);
    expect(
      events.some(
        (event) =>
          event.kind === 'authority_denied' &&
          event.payload?.seatId === 'seatA' &&
          event.payload?.toolName === 'orch_task_claim'
      )
    ).toBe(true);
    expect(tokenB).not.toBe(tokenA);

    await hub.dispose();
  });
});

describe('L3-B reactive wake topologies', () => {
  it('runs a moderated multi-seat channel discussion over HTTP MCP and converges via blackboard', async () => {
    const dataDir = makeTempDir('sdr-l3b-moderated-');
    const cwd = makeTempDir('sdr-l3b-moderated-cwd-');
    let leadCalls = 0;
    let architectCalls = 0;
    let coderCalls = 0;
    const leadPrompts: string[] = [];
    const actorHost = createFakeActorHost({
      handlers: {
        lead: async (request) => {
          leadCalls += 1;
          leadPrompts.push(request.prompt);
          if (leadCalls === 1) {
            await mcpToolCallFromRequest(request, 'orch_post_channel', {
              channelId: 'design',
              body: 'Coder, please weigh in',
              mentions: ['coder']
            });
          } else if (leadCalls === 2) {
            await mcpToolCallFromRequest(request, 'orch_blackboard_write', {
              key: 'consensus',
              value: { decision: 'approved' }
            });
          }
          return { assistantText: 'lead done', outcome: 'completed' };
        },
        architect: async (request) => {
          architectCalls += 1;
          if (architectCalls === 1) {
            await mcpToolCallFromRequest(request, 'orch_post_channel', {
              channelId: 'design',
              body: 'Architect proposal'
            });
          }
          return { assistantText: 'architect done', outcome: 'completed' };
        },
        coder: async (request) => {
          coderCalls += 1;
          if (coderCalls === 1) {
            await mcpToolCallFromRequest(request, 'orch_post_channel', {
              channelId: 'design',
              body: 'Coder agrees'
            });
          }
          return { assistantText: 'coder done', outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'mod-run', objective: 'Moderated', defaultCwd: cwd });
    await run.seats.registerSeat({ seatId: 'lead', name: 'Lead', runtimeId: 'antigravity' });
    await run.seats.registerSeat({
      seatId: 'architect',
      name: 'Architect',
      runtimeId: 'codex'
    });
    await run.seats.registerSeat({ seatId: 'coder', name: 'Coder', runtimeId: 'claude' });
    await run.bus.createChannel({
      channelId: 'design',
      name: 'Design',
      participantSeatIds: ['lead', 'architect', 'coder'],
      speakerPolicy: { kind: 'moderator', moderatorSeatId: 'lead' }
    });
    await run.start();
    await run.bus.postChannel({
      channelId: 'design',
      fromSeatId: 'lead',
      body: 'Kickoff',
      mentions: ['architect']
    });
    await run.waitForIdle({ timeoutMs: 8_000 });
    expect(architectCalls).toBe(1);
    expect(coderCalls).toBe(1);
    expect(leadCalls).toBe(2);
    expect((await run.tasks.getBlackboard('consensus'))?.value).toEqual({
      decision: 'approved'
    });
    const messages = await run.bus.readChannel('design');
    expect(messages.map((message) => message.fromSeatId)).toEqual([
      'lead',
      'architect',
      'lead',
      'coder'
    ]);
    expect(messages.map((message) => message.sequence)).toEqual([1, 2, 3, 4]);
    expect(leadPrompts).toHaveLength(2);
    expect(leadPrompts[1]).toContain('Coder agrees');
    expect(leadPrompts[1]).not.toContain('Coder, please weigh in');
    await hub.dispose();
  });

  it('stops round-robin channel wakes after maxRounds without stampede', async () => {
    const dataDir = makeTempDir('sdr-l3b-rr-');
    const cwd = makeTempDir('sdr-l3b-rr-cwd-');
    const calls: Record<string, number> = { a: 0, b: 0, c: 0 };
    const actorHost = createFakeActorHost({
      handlers: Object.fromEntries(
        ['a', 'b', 'c'].map((seatId) => [
          seatId,
          async (request: ActorTurnRequest) => {
            calls[seatId] = (calls[seatId] ?? 0) + 1;
            if (calls[seatId] === 1) {
              await mcpToolCallFromRequest(request, 'orch_post_channel', {
                channelId: 'rr',
                body: `${seatId} response`
              });
            }
            return { assistantText: `${seatId} done`, outcome: 'completed' };
          }
        ])
      )
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'rr-run', objective: 'Round robin', defaultCwd: cwd });
    for (const seatId of ['a', 'b', 'c']) {
      await run.seats.registerSeat({ seatId, name: seatId.toUpperCase(), runtimeId: 'codex' });
    }
    await run.bus.createChannel({
      channelId: 'rr',
      name: 'Round Robin',
      participantSeatIds: ['a', 'b', 'c'],
      speakerPolicy: { kind: 'round_robin', order: ['a', 'b', 'c'], maxRounds: 1 }
    });
    await run.start();
    await run.bus.postChannel({
      channelId: 'rr',
      fromSeatId: 'a',
      body: 'start',
      isHumanOrigin: true
    });
    await run.waitForIdle({ timeoutMs: 8_000 });
    expect(calls).toEqual({ a: 1, b: 1, c: 1 });
    const messages = await run.bus.readChannel('rr');
    expect(messages.map((message) => message.fromSeatId)).toEqual(['a', 'b', 'c', 'a']);
    expect(messages.map((message) => message.sequence)).toEqual([1, 2, 3, 4]);
    await hub.dispose();
  });
});

describe('L3-B worktree review, gates, hop breaker, recovery, and L2 integration', () => {
  it('runs worktree coding, mid-dispatch DecisionGate pause/resume, read-only review, and converges all_done', async () => {
    const repoDir = initGitRepo('sdr-l3b-wt-repo-');
    const dataDir = makeTempDir('sdr-l3b-wt-data-');
    const cwd = makeTempDir('sdr-l3b-wt-cwd-');
    let coderCalls = 0;
    let reviewerCalls = 0;
    const coderCwds: string[] = [];
    const gateOpened = deferred<string>();
    const actorHost = createFakeActorHost({
      handlers: {
        coder: async (request) => {
          coderCalls += 1;
          coderCwds.push(request.cwd);
          if (coderCalls === 1) {
            fs.writeFileSync(path.join(request.cwd, 'work.txt'), 'hello\nworld\n');
            const gateResult = await mcpToolCallFromRequest(request, 'orch_open_gate', {
              kind: 'approval',
              question: 'Proceed with implementation?',
              taskId: 'impl'
            });
            expect(gateResult.isError).toBe(false);
            gateOpened.resolve(gateResult.json.gateId as string);
          } else if (coderCalls === 2) {
            const report = await mcpToolCallFromRequest(request, 'orch_task_report', {
              outcome: 'in_review',
              summary: 'Implemented in worktree'
            });
            expect(report.isError).toBe(false);
          }
          return { assistantText: `coder ${coderCalls}`, outcome: 'completed' };
        },
        reviewer: async (request) => {
          reviewerCalls += 1;
          const review = await mcpToolCallFromRequest(request, 'orch_task_review', {
            taskId: 'impl',
            decision: 'accept',
            summary: 'Looks good'
          });
          expect(review.isError).toBe(false);
          return { assistantText: 'reviewed', outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'wt-run', objective: 'Worktree', defaultCwd: repoDir });
    await run.seats.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'codex',
      permissions: { mode: 'full-access' }
    });
    await run.seats.registerSeat({
      seatId: 'reviewer',
      name: 'Reviewer',
      runtimeId: 'pi',
      permissions: { mode: 'read-only' },
      authority: { canReviewTasks: true }
    });
    await run.tasks.createTask({
      taskId: 'impl',
      title: 'Implement worktree feature',
      spec: 'Create work.txt in the worktree',
      requiresReview: true
    });
    await run.start();
    const dispatch = await run.assignAndWakeTask({
      taskId: 'impl',
      seatId: 'coder',
      baseDir: repoDir,
      isolation: 'worktree',
      branchName: 'feature/l3b-review'
    });
    expect(dispatch.worktreeLeaseId).toBeTruthy();
    const gateId = await Promise.race([
      gateOpened.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timed out waiting for gate open')), 5_000)
      )
    ]);
    await run.gates.resolveGate({
      gateId,
      resolution: 'Proceed',
      chosenOption: 'yes',
      resolvedBy: 'human'
    });
    await run.waitForIdle({ timeoutMs: 10_000 });
    expect(coderCalls).toBe(2);
    expect(reviewerCalls).toBe(1);
    expect(await run.tasks.evaluateConvergence()).toBe('all_done');
    const task = await run.tasks.getTask('impl');
    expect(task?.status).toBe('completed');
    const gate = await run.gates.getGate(gateId);
    expect(gate?.status).toBe('resolved');
    const lease = await run.worktrees.getWorkspaceLease(dispatch.worktreeLeaseId!);
    expect(lease?.isolation).toBe('worktree');
    expect(lease?.status).toBe('released');
    expect(lease?.worktreeFate).toBe('kept');
    expect(coderCwds).toEqual([lease!.cwd, lease!.cwd]);
    expect(fs.existsSync(path.join(lease!.cwd, 'work.txt'))).toBe(true);
    const diff = await run.worktrees.inspectWorkspaceDiff(lease!.leaseId);
    expect(diff.changedFiles).toEqual([
      {
        path: 'work.txt',
        status: 'untracked',
        additions: 2,
        deletions: 0
      }
    ]);
    const requests = actorHost.getRequests();
    const coderRequests = requests.filter((request) => request.seatId === 'coder');
    expect(coderRequests).toHaveLength(2);
    for (const request of coderRequests) {
      expect(request.effectivePermissions?.mode).toBe('full-access');
      expect(request.effectivePermissions?.writablePaths).toContain(lease!.cwd);
    }
    const reviewerRequest = requests.find((request) => request.seatId === 'reviewer');
    expect(reviewerRequest?.effectivePermissions?.mode).toBe('read-only');
    expect(reviewerRequest?.cwd).toBe(lease!.cwd);
    expect(reviewerRequest?.prompt).toContain('Implemented in worktree');
    const downstreamLease = await run.worktrees.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'downstream',
      isolation: 'shared',
      access: 'full-access'
    });
    expect(downstreamLease.status).toBe('active');
    await run.worktrees.releaseWorkspace(downstreamLease.leaseId);
    const cleaned = await run.worktrees.releaseWorkspace(lease!.leaseId, {
      removeWorktree: true,
      force: true
    });
    expect(cleaned.worktreeFate).toBe('removed');
    expect(fs.existsSync(lease!.cwd)).toBe(false);
    await hub.dispose();
  });

  it('short-circuits an empty direct_mail wake after mail was already settled by an overlapping turn', async () => {
    const dataDir = makeTempDir('sdr-l3b-empty-wake-');
    const cwd = makeTempDir('sdr-l3b-empty-wake-cwd-');
    let calls = 0;
    const actorHost = createFakeActorHost({
      handlers: {
        worker: () => {
          calls += 1;
          return { assistantText: 'should not run', outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({
      runId: 'empty-wake-run',
      objective: 'Empty wake',
      defaultCwd: cwd
    });
    await run.seats.registerSeat({ seatId: 'worker', name: 'Worker', runtimeId: 'codex' });
    const sent = await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'worker',
      act: 'request',
      subject: 'Already consumed',
      body: 'Consumed before wake'
    });
    await run.bus.settleInbox('worker', {
      onlyMessageIds: [sent.message.messageId]
    });
    await run.gates.enqueueWake({
      seatId: 'worker',
      reason: 'direct_mail',
      sourceId: sent.message.messageId,
      priority: 2
    });
    const events: OrchestrationEvent[] = [];
    run.events((event) => events.push(event));
    await run.start();
    await run.waitForIdle({ timeoutMs: 5_000 });
    expect(calls).toBe(0);
    expect(events.some((event) => event.kind === 'seat_turn_started')).toBe(false);
    await hub.dispose();
  });

  it('prefers explicit canReviewTasks seats and falls back to review/qa/audit names only when none exist', async () => {
    const explicitDataDir = makeTempDir('sdr-l3b-review-explicit-');
    const explicitCwd = makeTempDir('sdr-l3b-review-explicit-cwd-');
    const explicitHub = createOrchestrationHub({ dataDir: explicitDataDir });
    const explicitRun = await explicitHub.createRun({
      runId: 'explicit-review-run',
      objective: 'Explicit reviewer',
      defaultCwd: explicitCwd
    });
    await explicitRun.seats.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'codex',
      onHold: true
    });
    await explicitRun.seats.registerSeat({
      seatId: 'rev',
      name: 'Rev',
      runtimeId: 'codex',
      onHold: true,
      authority: { canReviewTasks: true }
    });
    await explicitRun.seats.registerSeat({
      seatId: 'qa',
      name: 'QA',
      runtimeId: 'codex',
      onHold: true
    });
    await explicitRun.seats.registerSeat({
      seatId: 'audit',
      name: 'Audit',
      runtimeId: 'codex',
      onHold: true
    });
    await explicitRun.seats.registerSeat({
      seatId: 'reviewer-name',
      name: 'Reviewer Name',
      roleTitle: 'Reviewer',
      runtimeId: 'codex',
      onHold: true
    });
    await explicitRun.start();
    await explicitRun.tasks.createTask({
      taskId: 'rev-task',
      title: 'Review task',
      spec: 'Spec',
      requiresReview: true
    });
    const explicitDispatch = await explicitRun.tasks.claimTask({
      taskId: 'rev-task',
      seatId: 'coder'
    });
    await explicitRun.tasks.reportDispatch({
      dispatchId: explicitDispatch.dispatchId,
      leaseEpoch: explicitDispatch.leaseEpoch,
      outcome: 'in_review',
      summary: 'ready'
    });
    expect(await explicitRun.gates.listWakeItems('rev')).toHaveLength(1);
    expect(await explicitRun.gates.listWakeItems('qa')).toEqual([]);
    expect(await explicitRun.gates.listWakeItems('audit')).toEqual([]);
    expect(await explicitRun.gates.listWakeItems('reviewer-name')).toEqual([]);
    await explicitHub.dispose();

    const fallbackDataDir = makeTempDir('sdr-l3b-review-fallback-');
    const fallbackCwd = makeTempDir('sdr-l3b-review-fallback-cwd-');
    const fallbackHub = createOrchestrationHub({ dataDir: fallbackDataDir });
    const fallbackRun = await fallbackHub.createRun({
      runId: 'fallback-review-run',
      objective: 'Fallback reviewer',
      defaultCwd: fallbackCwd
    });
    await fallbackRun.seats.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'codex',
      onHold: true
    });
    await fallbackRun.seats.registerSeat({
      seatId: 'qa',
      name: 'QA',
      runtimeId: 'codex',
      onHold: true
    });
    await fallbackRun.seats.registerSeat({
      seatId: 'audit',
      name: 'Audit',
      runtimeId: 'codex',
      onHold: true
    });
    await fallbackRun.start();
    await fallbackRun.tasks.createTask({
      taskId: 'fb-task',
      title: 'Fallback review',
      spec: 'Spec',
      requiresReview: true
    });
    const fallbackDispatch = await fallbackRun.tasks.claimTask({
      taskId: 'fb-task',
      seatId: 'coder'
    });
    await fallbackRun.tasks.reportDispatch({
      dispatchId: fallbackDispatch.dispatchId,
      leaseEpoch: fallbackDispatch.leaseEpoch,
      outcome: 'in_review',
      summary: 'ready'
    });
    expect(await fallbackRun.gates.listWakeItems('qa')).toHaveLength(1);
    expect(await fallbackRun.gates.listWakeItems('audit')).toHaveLength(1);
    expect(await fallbackRun.gates.listWakeItems('coder')).toEqual([]);
    await fallbackHub.dispose();
  });

  it('auto-opens an escalation DecisionGate when autonomous mail hits maxAutonomousHops', async () => {
    const dataDir = makeTempDir('sdr-l3b-hop-');
    const cwd = makeTempDir('sdr-l3b-hop-cwd-');
    const sends: Record<string, number> = { p1: 0, p2: 0 };
    const actorHost = createFakeActorHost({
      handlers: {
        p1: async (request) => {
          const inbox = await mcpToolCallFromRequest(request, 'orch_read_inbox', {});
          const messages = (inbox.json?.messages ?? []) as Array<{ messageId: string }>;
          const latest = messages.at(-1);
          if (latest && sends.p1! < 12) {
            sends.p1 = (sends.p1 ?? 0) + 1;
            await mcpToolCallFromRequest(request, 'orch_send_mail', {
              toSeatId: 'p2',
              act: 'query',
              subject: 'p1 ping',
              body: 'p1 body',
              inReplyTo: latest.messageId
            });
          }
          return { assistantText: 'p1', outcome: 'completed' };
        },
        p2: async (request) => {
          const inbox = await mcpToolCallFromRequest(request, 'orch_read_inbox', {});
          const messages = (inbox.json?.messages ?? []) as Array<{ messageId: string }>;
          const latest = messages.at(-1);
          if (latest && sends.p2! < 12) {
            sends.p2 = (sends.p2 ?? 0) + 1;
            await mcpToolCallFromRequest(request, 'orch_send_mail', {
              toSeatId: 'p1',
              act: 'query',
              subject: 'p2 ping',
              body: 'p2 body',
              inReplyTo: latest.messageId
            });
          }
          return { assistantText: 'p2', outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'hop-run', objective: 'Hop breaker', defaultCwd: cwd });
    await run.seats.registerSeat({ seatId: 'p1', name: 'P1', runtimeId: 'codex' });
    await run.seats.registerSeat({ seatId: 'p2', name: 'P2', runtimeId: 'codex' });
    await run.start();
    await run.bus.sendMail({
      fromSeatId: 'human',
      toSeatId: 'p1',
      act: 'query',
      subject: 'start',
      body: 'start',
      isHumanOrigin: true
    });
    await run.waitForIdle({ timeoutMs: 10_000 });
    expect((sends.p1 ?? 0) + (sends.p2 ?? 0)).toBeLessThanOrEqual(10);
    const gates = await run.gates.listGates();
    expect(gates).toHaveLength(1);
    expect(gates[0]).toMatchObject({ kind: 'escalation', status: 'pending' });
    expect(gates[0]?.question).toContain('hop limit exceeded');
    await hub.dispose();
  });

  it('recovers active dispatch, dirty worktree, and unread mail after restart and completes work', async () => {
    const repoDir = initGitRepo('sdr-l3b-recover-repo-');
    const dataDir = makeTempDir('sdr-l3b-recover-data-');
    const cwd = makeTempDir('sdr-l3b-recover-cwd-');

    const hub1 = createOrchestrationHub({ dataDir });
    const run1 = await hub1.createRun({
      runId: 'crash-run',
      objective: 'Crash recovery',
      defaultCwd: repoDir
    });
    await run1.seats.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'codex',
      permissions: { mode: 'full-access' }
    });
    await run1.tasks.createTask({
      taskId: 'recover-task',
      title: 'Recover task',
      spec: 'Finish after restart'
    });
    const lease = await run1.worktrees.acquireWorkspace({
      baseDir: repoDir,
      ownerId: 'coder',
      isolation: 'worktree',
      access: 'full-access',
      branchName: 'recover-branch'
    });
    fs.writeFileSync(path.join(lease.cwd, 'dirty.txt'), 'uncommitted work\n');
    const dispatch = await run1.tasks.claimTask({
      taskId: 'recover-task',
      seatId: 'coder',
      worktreeLeaseId: lease.leaseId
    });
    const mail = await run1.bus.sendMail({
      fromSeatId: 'human',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Resume',
      body: 'RESUME_AFTER_CRASH'
    });
    expect(await run1.gates.listWakeItems('coder')).toEqual([]);
    await hub1.dispose();

    let handlerCalls = 0;
    const fake2 = createFakeActorHost({
      handlers: {
        coder: async (request) => {
          handlerCalls += 1;
          const claim = await mcpToolCallFromRequest(request, 'orch_task_claim', {
            taskId: 'recover-task'
          });
          expect(claim.isError).toBe(false);
          const report = await mcpToolCallFromRequest(request, 'orch_task_report', {
            outcome: 'completed',
            summary: 'Recovered after restart'
          });
          expect(report.isError).toBe(false);
          await mcpToolCallFromRequest(request, 'orch_blackboard_write', {
            key: 'recovered',
            value: { ok: true }
          });
          return { assistantText: 'recovered', outcome: 'completed' };
        }
      }
    });
    const hub2 = createOrchestrationHub({ dataDir, actorHost: fake2 });
    const run2 = await hub2.openRun('crash-run');
    const recovery = await run2.recoverAfterRestart();
    expect(recovery.fencedDispatchIds).toContain(dispatch.dispatchId);
    expect(recovery.releasedWorkspaceLeaseIds).toContain(lease.leaseId);
    expect(recovery.reenqueuedSeatIds).toContain('coder');
    const fenced = await run2.tasks.getDispatch(dispatch.dispatchId);
    expect(fenced).toMatchObject({
      status: 'fenced',
      liveness: 'fenced_unverified',
      fenceReason: 'restart_recovery'
    });
    expect((await run2.tasks.getTask('recover-task'))?.status).toBe('ready');
    const releasedLease = await run2.worktrees.getWorkspaceLease(lease.leaseId);
    expect(releasedLease?.status).toBe('released');
    expect(releasedLease?.worktreeFate).toBe('kept_dirty');
    expect(fs.existsSync(lease.cwd)).toBe(true);
    expect(fs.existsSync(path.join(lease.cwd, 'dirty.txt'))).toBe(true);
    const pendingWakes = await run2.gates.listWakeItems('coder');
    expect(pendingWakes[0]).toMatchObject({
      reason: 'direct_mail',
      sourceId: mail.message.messageId,
      priority: 2
    });

    await run2.start();
    await run2.waitForIdle({ timeoutMs: 8_000 });
    expect(handlerCalls).toBe(1);
    expect(await run2.tasks.evaluateConvergence()).toBe('all_done');
    expect((await run2.tasks.getTask('recover-task'))?.status).toBe('completed');
    expect((await run2.tasks.getBlackboard('recovered'))?.value).toEqual({ ok: true });
    expect((await run2.bus.getMessage(mail.message.messageId))?.status).toBe('settled');
    await hub2.dispose();
    void cwd;
  });

  it('rejects waitForIdle with idle_timeout while a turn is still in flight and stops cleanly', async () => {
    const dataDir = makeTempDir('sdr-l3b-idle-timeout-');
    const cwd = makeTempDir('sdr-l3b-idle-timeout-cwd-');
    const actorHost = createFakeActorHost({
      handlers: {
        slow: () => new Promise(() => {})
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({
      runId: 'timeout-run',
      objective: 'Timeout',
      defaultCwd: cwd
    });
    await run.seats.registerSeat({ seatId: 'slow', name: 'Slow', runtimeId: 'codex' });
    await run.start();
    await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'slow',
      act: 'request',
      subject: 'Hold',
      body: 'Never finishes'
    });
    let caught: unknown;
    try {
      await run.waitForIdle({ timeoutMs: 25 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OrchestrationError);
    expect((caught as OrchestrationError).code).toBe('idle_timeout');
    await hub.dispose();
  });

  it('mounts coordination MCP, seat briefing, and narrowed permissions on L2ActorHost with stable tokens across wakes', async () => {
    const l2DataDir = makeTempDir('sdr-l3b-l2-data-');
    const orchDataDir = makeTempDir('sdr-l3b-l2-orch-');
    const cwd = makeTempDir('sdr-l3b-l2-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ replyText: 'first l2 reply' }, { replyText: 'second l2 reply' }]
    });
    const l2Host = createL2ActorHost({
      dataDir: l2DataDir,
      runtime: fakeRuntime,
      handoff: false
    });
    const hub = createOrchestrationHub({ dataDir: orchDataDir, actorHost: l2Host });
    const run = await hub.createRun({
      runId: 'l2-run',
      objective: 'L2 integration',
      defaultCwd: cwd
    });
    await run.seats.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'claude',
      permissions: { mode: 'read-only' }
    });
    await run.start();
    await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'First',
      body: 'FIRST_L2_BODY'
    });
    await run.waitForIdle({ timeoutMs: 8_000 });
    const config1 = run.getSeatMcpConfig('coder')!;
    await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Second',
      body: 'SECOND_L2_BODY'
    });
    await run.waitForIdle({ timeoutMs: 8_000 });
    const config2 = run.getSeatMcpConfig('coder')!;
    expect(config2).toEqual(config1);
    expect(config1.transport).toBe('http');
    const opened = fakeRuntime.getOpenedSessions().filter((entry) => entry.runtimeId === 'claude');
    expect(opened).toHaveLength(1);
    const openOptions = opened[0]!.options;
    expect(openOptions.mcp?.servers).toContainEqual(config1);
    expect(openOptions.instructions?.appendSystemPrompt).toContain('seat coder');
    expect(openOptions.instructions?.appendSystemPrompt).toContain('l2-run');
    expect(openOptions.instructions?.appendSystemPrompt).toContain('orch_send_mail');
    expect(openOptions.permissions?.mode).toBe('read-only');
    const prompts = fakeRuntime.getPrompts(opened[0]!.sessionId);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('FIRST_L2_BODY');
    expect(prompts[1]).toContain('SECOND_L2_BODY');
    expect(await run.bus.listInbox('coder')).toEqual([]);
    await hub.dispose();
  });
});

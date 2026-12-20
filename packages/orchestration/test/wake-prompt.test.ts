import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WAKE_BODY_MAX,
  WAKE_TOTAL_MAX,
  buildSeatSystemBriefing,
  buildWakePrompt,
  createFakeActorHost,
  createOrchestrationHub,
  sanitizeAgentText,
  type ActorTurnRequest,
  type ChannelMessage,
  type DecisionGate,
  type DispatchLease,
  type MailMessage,
  type SeatDefinition,
  type TaskRecord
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

function makeSeat(seatId = 'coder'): SeatDefinition {
  return {
    seatId,
    name: 'Coder',
    roleTitle: 'Implementation',
    runtimeId: 'codex',
    maxConcurrent: 1,
    onHold: false,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString()
  };
}

function makeMail(
  messageId: string,
  body: string,
  overrides: Partial<MailMessage> = {}
): MailMessage {
  return {
    messageId,
    fromSeatId: 'lead',
    toSeatId: 'coder',
    act: 'request',
    subject: 'Subject',
    body,
    requiresReply: true,
    hops: 0,
    conversationId: 'conv-1',
    isHumanOrigin: false,
    status: 'active',
    createdAt: new Date().toISOString(),
    ...overrides
  };
}

async function mcpToolCallFromRequest(
  request: ActorTurnRequest,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly text: string; readonly isError: boolean; readonly json: any }> {
  const server = request.mcpServers?.[0];
  if (!server || server.transport !== 'http') {
    throw new Error('Missing HTTP MCP server config on actor request');
  }
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(server.headers ?? {})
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
  return { text, isError: json?.result?.isError === true, json: parsed };
}

describe('L3-B Asset L3-R3 wake prompt builder', () => {
  it('sanitizes control characters and builds inline, deferred, task, gate, channel, and briefing sections', () => {
    expect(sanitizeAgentText('a\r\nb\tc\u2028d\u2029e\x00\x07\x1b\x7f\x9f')).toBe(
      'a\nb  c\nd\ne'
    );
    expect(sanitizeAgentText(undefined)).toBe('');

    const seat = makeSeat();
    const short = makeMail('m-short', 'Hello\x1b[31m RED\x07 body');
    const longBody = `OVERSIZED-${'X'.repeat(WAKE_BODY_MAX + 10)}`;
    const long = makeMail('m-long', longBody, { subject: 'Large\x07subject' });
    const task: TaskRecord = {
      taskId: 'task-1',
      title: 'Build\x1b[31m feature',
      spec: 'Spec\x07 details',
      deps: [],
      assigneeSeatId: 'coder',
      requiresReview: true,
      status: 'in_progress',
      revision: 2,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    };
    const dispatch: DispatchLease = {
      dispatchId: 'dispatch-1',
      taskId: 'task-1',
      seatId: 'coder',
      leaseEpoch: 1,
      attemptNumber: 1,
      status: 'active',
      liveness: 'active',
      summary: 'Implemented\x1b[31m feature',
      artifacts: ['src/a.ts', 'src/b.ts'],
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString()
    };
    const gate: DecisionGate = {
      gateId: 'gate-1',
      kind: 'approval',
      question: 'Approve\x07?',
      status: 'resolved',
      resolution: 'Approved\x1b[0m',
      chosenOption: 'yes',
      resolvedBy: 'human',
      createdAt: new Date(0).toISOString(),
      resolvedAt: new Date(0).toISOString()
    };
    const channelPost: ChannelMessage = {
      channelId: 'design',
      sequence: 3,
      messageId: 'cm-1',
      fromSeatId: 'architect',
      body: 'Channel\x07 body',
      mentions: [],
      isHumanOrigin: false,
      wakeSeatIds: [],
      skippedHeldSeatIds: [],
      createdAt: new Date(0).toISOString()
    };
    const result = buildWakePrompt({
      runId: 'run-1',
      objective: 'Ship\x1b feature',
      seat,
      wakeBatch: [
        {
          wakeId: 'w1',
          seatId: 'coder',
          reason: 'direct_mail',
          sourceId: 'm-short',
          priority: 2,
          createdAt: new Date(0).toISOString()
        }
      ],
      inboxMessages: [short, long],
      unreadChannelPosts: [channelPost],
      activeDispatch: dispatch,
      activeTask: task,
      resolvedGates: [gate],
      cwd: '/tmp/work'
    });
    expect(result.autoFiledMessageIds).toEqual(['m-short']);
    expect(result.deferredMessageIds).toEqual(['m-long']);
    expect(result.deferredMessages[0]).toMatchObject({
      messageId: 'm-long',
      charLength: WAKE_BODY_MAX + 20
    });
    expect(result.prompt).toContain('m-short');
    expect(result.prompt).toContain('Hello');
    expect(result.prompt).toContain('RED body');
    expect(result.prompt).not.toContain('\x1b');
    expect(result.prompt).not.toContain('\x07');
    expect(result.prompt).toContain('m-long');
    expect(result.prompt).toContain('orch_read_inbox');
    expect(result.prompt).not.toContain('OVERSIZED-');
    expect(result.prompt).toContain('task-1');
    expect(result.prompt).toContain('dispatch-1');
    expect(result.prompt).toContain('Implemented');
    expect(result.prompt).toContain('src/a.ts');
    expect(result.prompt).toContain('src/b.ts');
    expect(result.prompt).toContain('/tmp/work');
    expect(result.prompt).toContain('Build');
    expect(result.prompt).toContain('feature');
    expect(result.prompt).toContain('Spec details');
    expect(result.prompt).toContain('gate-1');
    expect(result.prompt).toContain('Approved');
    expect(result.prompt).toContain('Channel body');
    expect(result.prompt).toContain('design');
    expect(result.channelCursorUpdates).toEqual({ design: 3 });

    const briefing = buildSeatSystemBriefing({
      runId: 'run-1',
      objective: 'Ship feature',
      seat
    });
    expect(briefing).toContain('coder');
    expect(briefing).toContain('Coder');
    expect(briefing).toContain('run-1');
    expect(briefing).toContain('Ship feature');
    expect(briefing).toContain('orch_send_mail');
    expect(briefing).toContain('sidera_orchestration');
  });

  it('enforces the 12,000 character cumulative inline budget and defers overflow without truncating inline', () => {
    const messages = Array.from({ length: 4 }, (_, index) =>
      makeMail(`m-${index + 1}`, String(index + 1).repeat(WAKE_BODY_MAX))
    );
    const result = buildWakePrompt({
      runId: 'run-1',
      objective: 'Budget test',
      seat: makeSeat(),
      wakeBatch: [],
      inboxMessages: messages,
      unreadChannelPosts: []
    });
    expect(result.autoFiledMessageIds).toEqual(['m-1', 'm-2', 'm-3']);
    expect(result.deferredMessageIds).toEqual(['m-4']);
    expect(result.deferredMessages[0]?.charLength).toBe(WAKE_BODY_MAX);
    expect(result.prompt).toContain('m-1');
    expect(result.prompt).toContain('m-3');
    expect(result.prompt).toContain('m-4');
    expect(result.prompt).toContain('orch_read_inbox');
    expect(WAKE_TOTAL_MAX).toBe(12_000);
  });
});

describe('L3-B reactive wake settlement and deferred inbox handling', () => {
  it('inlines short mail, auto-settles on completed turn, keeps crossing mail, and wakes a follow-up turn', async () => {
    const dataDir = makeTempDir('sdr-l3b-settle-');
    const cwd = makeTempDir('sdr-l3b-settle-cwd-');
    const prompts: string[] = [];
    let workerCalls = 0;
    let runRef: Awaited<ReturnType<ReturnType<typeof createOrchestrationHub>['createRun']>>;
    const actorHost = createFakeActorHost({
      handlers: {
        worker: async (request) => {
          workerCalls += 1;
          prompts.push(request.prompt);
          if (workerCalls === 1) {
            const peerConfig = runRef.getSeatMcpConfig('peer')!;
            if (peerConfig.transport !== 'http') throw new Error('expected http mcp');
            const response = await fetch(peerConfig.url, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(peerConfig.headers ?? {})
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                  name: 'orch_send_mail',
                  arguments: {
                    toSeatId: 'worker',
                    act: 'inform',
                    subject: 'Crossing',
                    body: 'CROSSING_MAIL_BODY'
                  }
                }
              })
            });
            expect(response.status).toBe(200);
          }
          return { assistantText: `turn ${workerCalls}`, outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'settle-run', objective: 'Settle', defaultCwd: cwd });
    runRef = run;
    await run.seats.registerSeat({ seatId: 'worker', name: 'Worker', runtimeId: 'codex' });
    await run.seats.registerSeat({ seatId: 'peer', name: 'Peer', runtimeId: 'codex' });
    await run.start();
    const sent = await run.bus.sendMail({
      fromSeatId: 'peer',
      toSeatId: 'worker',
      act: 'request',
      subject: 'Short',
      body: 'SHORT_BODY\x1b[31m ALERT\x07'
    });
    await run.waitForIdle({ timeoutMs: 5_000 });
    expect(workerCalls).toBe(2);
    expect(prompts[0]).toContain('SHORT_BODY');
    expect(prompts[0]).toContain('ALERT');
    expect(prompts[0]).not.toContain('\x1b');
    expect(prompts[0]).not.toContain('\x07');
    expect(prompts[1]).toContain('CROSSING_MAIL_BODY');
    const messages = await run.bus.listMessages();
    expect(messages.find((message) => message.messageId === sent.message.messageId)?.status).toBe(
      'settled'
    );
    const crossing = messages.find((message) => message.body === 'CROSSING_MAIL_BODY');
    expect(crossing?.status).toBe('settled');
    expect(await run.bus.listInbox('worker')).toEqual([]);
    await hub.dispose();
  });

  it('defers oversized mail and only settles it when fetched via orch_read_inbox({ messageId, settle: true })', async () => {
    const dataDir = makeTempDir('sdr-l3b-defer-');
    const cwd = makeTempDir('sdr-l3b-defer-cwd-');
    const longBody = `DEFERRED_MARKER_${'Z'.repeat(WAKE_BODY_MAX + 100)}`;
    const prompts: string[] = [];
    let settledViaTool = false;
    const actorHost = createFakeActorHost({
      handlers: {
        worker: async (request) => {
          prompts.push(request.prompt);
          const list = await mcpToolCallFromRequest(request, 'orch_read_inbox', {});
          const messages = list.json?.messages as Array<{ messageId: string; status: string }>;
          expect(messages.some((message) => message.status === 'active')).toBe(true);
          const target = messages.find((message) => message.status === 'active');
          const fetched = await mcpToolCallFromRequest(request, 'orch_read_inbox', {
            messageId: target!.messageId,
            settle: true
          });
          expect(fetched.isError).toBe(false);
          settledViaTool = true;
          return { assistantText: 'fetched', outcome: 'completed' };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'defer-run', objective: 'Defer', defaultCwd: cwd });
    await run.seats.registerSeat({ seatId: 'worker', name: 'Worker', runtimeId: 'codex' });
    await run.start();
    const sent = await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'worker',
      act: 'request',
      subject: 'Oversized',
      body: longBody
    });
    await run.waitForIdle({ timeoutMs: 5_000 });
    expect(settledViaTool).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('orch_read_inbox');
    expect(prompts[0]).toContain(sent.message.messageId);
    expect(prompts[0]).not.toContain('DEFERRED_MARKER_');
    expect(prompts[0]).toContain(`charLength=${longBody.length}`);
    const message = await run.bus.getMessage(sent.message.messageId);
    expect(message?.status).toBe('settled');
    expect(await run.bus.listInbox('worker')).toEqual([]);
    await hub.dispose();
  });

  it('does not settle inline mail when a turn fails or aborts', async () => {
    const dataDir = makeTempDir('sdr-l3b-fail-');
    const cwd = makeTempDir('sdr-l3b-fail-cwd-');
    let calls = 0;
    const actorHost = createFakeActorHost({
      handlers: {
        worker: () => {
          calls += 1;
          return {
            assistantText: '',
            outcome: calls === 1 ? 'failed' : 'aborted',
            errorMessage: 'simulated failure'
          };
        }
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'fail-run', objective: 'Fail', defaultCwd: cwd });
    await run.seats.registerSeat({ seatId: 'worker', name: 'Worker', runtimeId: 'codex' });
    await run.start();
    const first = await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'worker',
      act: 'request',
      subject: 'Will fail',
      body: 'FAIL_BODY'
    });
    await run.waitForIdle({ timeoutMs: 5_000 });
    expect(calls).toBe(1);
    expect((await run.bus.getMessage(first.message.messageId))?.status).toBe('active');

    const second = await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'worker',
      act: 'request',
      subject: 'Will abort',
      body: 'ABORT_BODY'
    });
    await run.waitForIdle({ timeoutMs: 5_000 });
    expect(calls).toBe(2);
    expect((await run.bus.getMessage(second.message.messageId))?.status).toBe('active');
    await hub.dispose();
  });
});

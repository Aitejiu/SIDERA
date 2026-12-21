import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  createFakeActorHost,
  createGateAndWakeManager,
  createOrchestrationHub,
  type OrchestrationEvent,
  type SeatDefinition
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

describe('L3-A wake-and-gates primitive', () => {
  it('opens, resolves, and cancels DecisionGates with validation', async () => {
    const manager = createGateAndWakeManager();
    const gate = await manager.openGate({
      kind: 'approval',
      question: 'Ship release?',
      options: ['yes', 'no'],
      requestedBySeatId: 'lead',
      taskId: 'task-1'
    });
    expect(gate).toMatchObject({
      kind: 'approval',
      question: 'Ship release?',
      options: ['yes', 'no'],
      requestedBySeatId: 'lead',
      taskId: 'task-1',
      status: 'pending'
    });
    expect(await manager.getGate(gate.gateId)).toMatchObject({ status: 'pending' });

    const resolved = await manager.resolveGate({
      gateId: gate.gateId,
      resolution: 'Approved for production',
      chosenOption: 'yes',
      resolvedBy: 'human'
    });
    expect(resolved).toMatchObject({
      status: 'resolved',
      resolution: 'Approved for production',
      chosenOption: 'yes',
      resolvedBy: 'human'
    });
    expect(resolved.resolvedAt).toBeTruthy();
    await expect(
      manager.resolveGate({
        gateId: gate.gateId,
        resolution: 'Again',
        resolvedBy: 'human'
      })
    ).rejects.toThrow(OrchestrationConflictError);

    const second = await manager.openGate({
      kind: 'clarification',
      question: 'Which branch?'
    });
    const cancelled = await manager.cancelGate(second.gateId, 'not needed');
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.reason).toBe('not needed');
    expect((await manager.listGates()).map((entry) => entry.gateId)).toEqual([
      gate.gateId,
      second.gateId
    ]);
    await expect(
      manager.openGate({ kind: 'unknown' as never, question: 'x' })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      manager.resolveGate({ gateId: 'missing', resolution: 'x', resolvedBy: 'human' })
    ).rejects.toThrow(OrchestrationNotFoundError);
  });

  it('coalesces pending wake bursts and respects onHold and maxConcurrent', async () => {
    let seat: SeatDefinition = {
      seatId: 's1',
      name: 'Seat 1',
      runtimeId: 'codex',
      maxConcurrent: 1,
      onHold: false,
      createdAt: '',
      updatedAt: ''
    };
    let activeCount = 0;
    const manager = createGateAndWakeManager({
      getSeat: () => seat,
      getActiveCount: () => activeCount
    });
    await manager.enqueueWake({ seatId: 's1', reason: 'mail', sourceId: 'm1', priority: 1 });
    await manager.enqueueWake({ seatId: 's1', reason: 'channel', sourceId: 'c1' });
    await manager.enqueueWake({ seatId: 's1', reason: 'mail', sourceId: 'm2', priority: 3 });
    await manager.enqueueWake({ seatId: 's2', reason: 'mail', sourceId: 'm3' });

    seat = { ...seat, onHold: true };
    expect(await manager.drainWakeBatch('s1')).toEqual([]);
    expect(await manager.listWakeItems('s1')).toHaveLength(3);

    seat = { ...seat, onHold: false };
    activeCount = 1;
    expect(await manager.drainWakeBatch('s1')).toEqual([]);
    activeCount = 0;
    const batch = await manager.drainWakeBatch('s1');
    expect(batch).toHaveLength(1);
    expect(batch[0]).toMatchObject({
      seatId: 's1',
      reason: 'mail,channel',
      sourceId: 'm1',
      priority: 1,
      count: 3,
      reasons: ['mail', 'channel'],
      sourceIds: ['m1', 'c1', 'm2']
    });
    expect(await manager.listWakeItems('s1')).toEqual([]);
    expect(await manager.listWakeItems('s2')).toHaveLength(1);
    const single = await manager.drainWakeBatch('s2');
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ seatId: 's2', reason: 'mail', priority: 3, count: 1 });
  });

  it('orders coalesced wake items by ascending priority with FIFO tie-break and defaults priority to 3', async () => {
    const manager = createGateAndWakeManager();
    const defaultItem = await manager.enqueueWake({
      seatId: 's-default',
      reason: 'channel_wake',
      sourceId: 'd1'
    });
    expect(defaultItem.priority).toBe(3);
    await manager.enqueueWake({ seatId: 's1', reason: 'normal-first', sourceId: 'n1', priority: 3 });
    await manager.enqueueWake({ seatId: 's1', reason: 'urgent', sourceId: 'u1', priority: 1 });
    await manager.enqueueWake({ seatId: 's1', reason: 'high', sourceId: 'h1', priority: 2 });
    await manager.enqueueWake({
      seatId: 's1',
      reason: 'normal-second',
      sourceId: 'n2',
      priority: 3
    });
    const batch = await manager.drainWakeBatch('s1');
    expect(batch).toHaveLength(1);
    expect(batch[0]).toMatchObject({
      priority: 1,
      sourceId: 'u1',
      reasons: ['urgent', 'high', 'normal-first', 'normal-second'],
      sourceIds: ['u1', 'h1', 'n1', 'n2'],
      count: 4
    });
  });
});

describe('L3-A orchestration hub composition and persistence', () => {
  it('composes all five primitives, coordinates gates/tasks/wakes, and survives reopen from disk', async () => {
    const dataDir = makeTempDir('sdr-l3-hub-');
    const workspaceDir = makeTempDir('sdr-l3-hub-ws-');
    const actorHost = createFakeActorHost({
      handlers: {
        coder: (request) => ({ assistantText: `handled ${request.prompt}`, outcome: 'completed' })
      }
    });
    const hub = createOrchestrationHub({ dataDir, actorHost });
    const run = await hub.createRun({ runId: 'run-a', objective: 'Build L3 feature' });
    expect(run.id).toBe('run-a');
    expect(run.runId).toBe('run-a');
    await expect(hub.createRun({ runId: 'run-a', objective: 'Dup' })).rejects.toThrow(
      OrchestrationConflictError
    );

    const events: OrchestrationEvent[] = [];
    const unsubscribe = run.events((event) => events.push(event));

    await run.seats.registerSeat({ seatId: 'lead', name: 'Lead', runtimeId: 'antigravity' });
    await run.seats.registerSeat({ seatId: 'coder', name: 'Coder', runtimeId: 'codex' });

    const mail = await run.bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Task',
      body: 'Implement it',
      sendKey: 'mail-1'
    });
    expect(mail.message.requiresReply).toBe(true);
    const channel = await run.bus.createChannel({
      channelId: 'standup',
      name: 'Standup',
      participantSeatIds: ['lead', 'coder'],
      speakerPolicy: { kind: 'moderator', moderatorSeatId: 'lead' }
    });
    const posted = await run.bus.postChannel({
      channelId: channel.channelId,
      fromSeatId: 'coder',
      body: 'status update'
    });
    expect(posted.wakeSeatIds).toEqual(['lead']);

    const task = await run.tasks.createTask({
      taskId: 'task-1',
      title: 'Feature',
      spec: 'Build feature',
      assigneeSeatId: 'coder'
    });
    expect(task.status).toBe('ready');
    await run.tasks.putBlackboard({ key: 'plan', value: { step: 1 }, authorSeatId: 'lead' });
    const lease = await run.worktrees.acquireWorkspace({
      baseDir: workspaceDir,
      ownerId: 'coder',
      isolation: 'shared',
      access: 'full-access'
    });
    expect(lease.status).toBe('active');

    const gate = await run.gates.openGate({
      kind: 'approval',
      question: 'Approve design?',
      requestedBySeatId: 'lead',
      taskId: 'task-1'
    });
    expect((await run.tasks.getTask('task-1'))?.status).toBe('blocked');
    expect((await run.tasks.getTask('task-1'))?.blockedByGateId).toBe(gate.gateId);

    await run.gates.resolveGate({
      gateId: gate.gateId,
      resolution: 'Approved',
      chosenOption: 'yes',
      resolvedBy: 'human'
    });
    expect((await run.tasks.getTask('task-1'))?.status).toBe('ready');
    const wakes = await run.gates.drainWakeBatch('lead');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.sourceId).toBe(gate.gateId);

    unsubscribe();
    expect(events.length).toBeGreaterThan(5);
    expect(events.map((event) => event.seq)).toEqual(
      events.map((_, index) => index + 1)
    );
    expect(events.some((event) => event.kind === 'seat_registered')).toBe(true);
    expect(events.some((event) => event.kind === 'gate_opened')).toBe(true);
    expect(events.some((event) => event.kind === 'gate_resolved')).toBe(true);
    expect(events.some((event) => event.kind === 'wake_enqueued')).toBe(true);

    const runDir = path.join(dataDir, 'runs', 'run-a');
    for (const file of [
      'state.json',
      'events.jsonl',
      'receipts.json',
      path.join('mailboxes', 'coder.json'),
      path.join('channels', 'standup.jsonl')
    ]) {
      const filePath = path.join(runDir, file);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }

    await hub.dispose();
    const reopenedHub = createOrchestrationHub({ dataDir });
    const runs = await reopenedHub.listRuns();
    expect(runs.map((state) => state.runId)).toEqual(['run-a']);
    const reopened = await reopenedHub.openRun('run-a');
    expect((await reopened.seats.getSeat('coder'))?.name).toBe('Coder');
    expect((await reopened.tasks.getTask('task-1'))?.status).toBe('ready');
    expect(await reopened.bus.listMessages()).toHaveLength(1);
    expect(await reopened.bus.readChannel('standup')).toHaveLength(1);
    expect((await reopened.gates.getGate(gate.gateId))?.status).toBe('resolved');
    expect((await reopened.tasks.getBlackboard('plan'))?.value).toEqual({ step: 1 });

    const replayed: OrchestrationEvent[] = [];
    reopened.events((event) => replayed.push(event), { afterSeq: 0 })();
    expect(replayed.map((event) => event.seq)).toEqual(events.map((event) => event.seq));

    await reopened.seats.registerSeat({ seatId: 'reviewer', name: 'Reviewer', runtimeId: 'pi' });
    const newEvents: OrchestrationEvent[] = [];
    const unsubscribeNew = reopened.events((event) => newEvents.push(event), {
      afterSeq: events.at(-1)!.seq
    });
    await reopened.tasks.createTask({ taskId: 'task-2', title: 'Second', spec: 'Second' });
    unsubscribeNew();
    expect(newEvents).toHaveLength(2);
    expect(newEvents[0]!.kind).toBe('seat_registered');
    expect(newEvents[1]!.kind).toBe('task_created');
    expect(newEvents[1]!.seq).toBe(events.at(-1)!.seq + 2);

    await reopenedHub.deleteRun('run-a');
    expect(fs.existsSync(runDir)).toBe(false);
    await expect(reopenedHub.openRun('run-a')).rejects.toThrow(OrchestrationNotFoundError);
    await reopenedHub.dispose();
  });

  it('keeps mid-dispatch gate tasks in_progress and resumes the owning dispatch without double-claim races', async () => {
    const dataDir = makeTempDir('sdr-l3-hub-midgate-');
    const hub = createOrchestrationHub({ dataDir });
    const run = await hub.createRun({ objective: 'Mid-dispatch gate' });
    await run.seats.registerSeat({ seatId: 'coder', name: 'Coder', runtimeId: 'codex' });
    await run.tasks.createTask({
      taskId: 'task-mid',
      title: 'Mid dispatch',
      spec: 'Gate while active',
      assigneeSeatId: 'coder'
    });
    const dispatch = await run.tasks.claimTask({ taskId: 'task-mid', seatId: 'coder' });
    await expect(
      run.tasks.claimTask({ taskId: 'task-mid', seatId: 'coder-2' })
    ).rejects.toThrow(OrchestrationConflictError);
    const gate = await run.gates.openGate({
      kind: 'approval',
      question: 'Continue mid-flight?',
      taskId: 'task-mid'
    });
    expect((await run.tasks.getTask('task-mid'))?.status).toBe('blocked');
    expect((await run.tasks.getTask('task-mid'))?.activeDispatchId).toBe(dispatch.dispatchId);

    await run.gates.resolveGate({
      gateId: gate.gateId,
      resolution: 'Continue',
      resolvedBy: 'human'
    });
    const unblocked = await run.tasks.getTask('task-mid');
    expect(unblocked?.status).toBe('in_progress');
    expect(unblocked?.blockedByGateId).toBeUndefined();
    const pendingWakes = await run.gates.listWakeItems('coder');
    expect(pendingWakes).toHaveLength(1);
    expect(pendingWakes[0]).toMatchObject({
      reason: 'gate_resolved',
      sourceId: gate.gateId,
      priority: 1
    });
    await run.tasks.reportDispatch({
      dispatchId: dispatch.dispatchId,
      leaseEpoch: dispatch.leaseEpoch,
      outcome: 'completed',
      summary: 'completed after gate'
    });
    expect((await run.tasks.getTask('task-mid'))?.status).toBe('completed');
    const wakes = await run.gates.drainWakeBatch('coder');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      reason: 'gate_resolved',
      sourceId: gate.gateId,
      priority: 1
    });

    await run.tasks.createTask({ taskId: 'task-cancel-gate', title: 'Cancel gate', spec: 'Spec' });
    const dispatch2 = await run.tasks.claimTask({ taskId: 'task-cancel-gate', seatId: 'coder' });
    const gate2 = await run.gates.openGate({
      kind: 'clarification',
      question: 'Optional?',
      taskId: 'task-cancel-gate'
    });
    await run.gates.cancelGate(gate2.gateId, 'no longer needed');
    expect((await run.tasks.getTask('task-cancel-gate'))?.status).toBe('in_progress');
    await run.tasks.reportDispatch({
      dispatchId: dispatch2.dispatchId,
      leaseEpoch: dispatch2.leaseEpoch,
      outcome: 'completed',
      summary: 'done'
    });
    expect((await run.tasks.getTask('task-cancel-gate'))?.status).toBe('completed');
    await hub.dispose();
  });

  it('skips onHold seats from hub channel wakes and emits skippedHeldSeatIds audit', async () => {
    const dataDir = makeTempDir('sdr-l3-hub-hold-');
    const hub = createOrchestrationHub({ dataDir });
    const run = await hub.createRun({ objective: 'Hold audit' });
    await run.seats.registerSeat({ seatId: 'a', name: 'A', runtimeId: 'codex' });
    await run.seats.registerSeat({
      seatId: 'b',
      name: 'B',
      runtimeId: 'codex',
      onHold: true
    });
    const events: OrchestrationEvent[] = [];
    run.events((event) => events.push(event));
    await run.bus.createChannel({
      channelId: 'hold-chan',
      name: 'Hold channel',
      participantSeatIds: ['a', 'b'],
      speakerPolicy: { kind: 'mention_only' }
    });
    const message = await run.bus.postChannel({
      channelId: 'hold-chan',
      fromSeatId: 'a',
      body: 'ping held seat',
      mentions: ['b']
    });
    expect(message.wakeSeatIds).toEqual([]);
    expect(message.skippedHeldSeatIds).toEqual(['b']);
    const posted = events.find((event) => event.kind === 'channel_message_posted');
    expect(posted?.payload?.skippedHeldSeatIds).toEqual(['b']);
    await hub.dispose();
  });
});

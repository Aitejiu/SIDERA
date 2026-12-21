import { describe, expect, it } from 'vitest';
import {
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  createMessagingBus,
  createSeatManager,
  narrowPermissions
} from '../src/index.js';

describe('L3-A seats and permissions primitive', () => {
  it('narrows permissions monotonically across the mode lattice, tool union, and path intersection', () => {
    const readOnly = narrowPermissions(
      { mode: 'read-only', writablePaths: ['/repo'] },
      { mode: 'full-access', writablePaths: ['/repo/src'] }
    );
    expect(readOnly.mode).toBe('read-only');
    expect(readOnly.writablePaths).toEqual([]);

    expect(narrowPermissions({ mode: 'inherit' }, { mode: 'full-access' }).mode).toBe('inherit');
    expect(narrowPermissions({ mode: 'full-access' }, { mode: 'inherit' }).mode).toBe('inherit');
    expect(narrowPermissions({ mode: 'full-access' }, { mode: 'full-access' }).mode).toBe(
      'full-access'
    );
    expect(narrowPermissions(undefined, undefined).mode).toBe('inherit');

    const combined = narrowPermissions(
      {
        mode: 'full-access',
        disallowedTools: ['rm', 'write'],
        writablePaths: ['/repo', '/shared']
      },
      {
        mode: 'full-access',
        disallowedTools: ['write', 'bash'],
        writablePaths: ['/repo/src', '/shared/x', '/repo2', '/other']
      }
    );
    expect(combined).toEqual({
      mode: 'full-access',
      disallowedTools: ['rm', 'write', 'bash'],
      writablePaths: ['/repo/src', '/shared/x']
    });

    expect(
      narrowPermissions(
        { mode: 'full-access' },
        { mode: 'full-access', writablePaths: ['/only-child'] }
      ).writablePaths
    ).toEqual(['/only-child']);
    expect(
      narrowPermissions(
        { mode: 'full-access', writablePaths: ['/only-parent'] },
        { mode: 'full-access' }
      ).writablePaths
    ).toEqual(['/only-parent']);
  });

  it('registers, updates, holds, gets, and lists seats with defaults and validation', async () => {
    const manager = createSeatManager();
    const seat = await manager.registerSeat({
      seatId: 'coder',
      name: 'Coder',
      roleTitle: 'Implementation',
      runtimeId: 'codex',
      permissions: { mode: 'full-access' }
    });
    expect(seat).toMatchObject({
      seatId: 'coder',
      name: 'Coder',
      runtimeId: 'codex',
      maxConcurrent: 1,
      onHold: false
    });
    expect(seat.createdAt).toBeTruthy();
    expect(seat.updatedAt).toBe(seat.createdAt);

    const held = await manager.setHold('coder', true);
    expect(held.onHold).toBe(true);

    const updated = await manager.updateSeat('coder', {
      name: 'Senior Coder',
      maxConcurrent: 2,
      model: 'gpt-5'
    });
    expect(updated).toMatchObject({
      seatId: 'coder',
      name: 'Senior Coder',
      maxConcurrent: 2,
      onHold: true,
      model: 'gpt-5'
    });
    expect((await manager.getSeat('coder'))?.name).toBe('Senior Coder');
    expect(await manager.getSeat('missing')).toBeNull();
    expect((await manager.listSeats()).map((entry) => entry.seatId)).toEqual(['coder']);

    await expect(
      manager.registerSeat({ seatId: 'bad', name: 'Bad', runtimeId: 'codex', maxConcurrent: 0 })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(manager.updateSeat('missing', { name: 'X' })).rejects.toThrow(
      OrchestrationNotFoundError
    );
  });
});

describe('L3-A messaging bus primitive', () => {
  it('derives requiresReply, deduplicates active sendKeys, tracks hops, and breaks autonomous loops', async () => {
    const bus = createMessagingBus({ maxAutonomousHops: 2 });
    const request = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Implement',
      body: 'Please implement',
      sendKey: 'req-1'
    });
    expect(request.message.requiresReply).toBe(true);
    expect(request.message.hops).toBe(0);

    const duplicate = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Implement again',
      body: 'Duplicate should be deduped',
      sendKey: 'req-1'
    });
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.message.messageId).toBe(request.message.messageId);
    expect(await bus.listInbox('coder')).toHaveLength(1);

    const note = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'note',
      subject: 'FYI',
      body: 'Passive note',
      sendKey: 'note-1'
    });
    expect(note.message.requiresReply).toBe(false);

    const humanReply = await bus.sendMail({
      fromSeatId: 'coder',
      toSeatId: 'lead',
      act: 'inform',
      subject: 'Human injected',
      body: 'Reset hop counter',
      inReplyTo: request.message.messageId,
      isHumanOrigin: true
    });
    expect(humanReply.message.hops).toBe(0);
    expect(humanReply.message.conversationId).toBe(request.message.conversationId);

    const hop1 = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'query',
      subject: 'Ping 1',
      body: 'Ping',
      inReplyTo: request.message.messageId
    });
    expect(hop1.message.hops).toBe(1);
    const hop2 = await bus.sendMail({
      fromSeatId: 'coder',
      toSeatId: 'lead',
      act: 'query',
      subject: 'Ping 2',
      body: 'Ping',
      inReplyTo: hop1.message.messageId
    });
    expect(hop2.message.hops).toBe(2);
    const hop3 = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'query',
      subject: 'Ping 3',
      body: 'Ping',
      inReplyTo: hop2.message.messageId
    });
    expect(hop3.hopLimitExceeded).toBe(true);
    expect(hop3.hops).toBe(3);
    expect(hop3.message.status).toBe('refused');
    expect((await bus.listInbox('coder')).some((message) => message.messageId === hop3.message.messageId)).toBe(
      false
    );
  });

  it('settles only cutoff-matched inbox messages, keeps crossing messages, and reports unanswered requests', async () => {
    const bus = createMessagingBus();
    const first = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'First',
      body: 'Do first'
    });
    await new Promise((resolve) => setTimeout(resolve, 8));
    const second = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'query',
      subject: 'Second',
      body: 'Crossing message'
    });

    const settled = await bus.settleInbox('coder', {
      beforeTimestamp: Date.parse(second.message.createdAt) - 1
    });
    expect(settled.moved.map((message) => message.messageId)).toEqual([first.message.messageId]);
    expect(settled.moved[0]?.status).toBe('settled');
    expect(settled.kept.map((message) => message.messageId)).toEqual([second.message.messageId]);
    expect(settled.unanswered.map((message) => message.messageId)).toEqual([
      first.message.messageId
    ]);
    expect(await bus.listInbox('coder')).toHaveLength(1);
    expect(await bus.listInbox('coder', { includeSettled: true })).toHaveLength(2);

    const answered = await bus.sendMail({
      fromSeatId: 'lead',
      toSeatId: 'coder',
      act: 'request',
      subject: 'Answered',
      body: 'Reply will exist'
    });
    await bus.sendMail({
      fromSeatId: 'coder',
      toSeatId: 'lead',
      act: 'agree',
      subject: 'Done',
      body: 'Acknowledged',
      inReplyTo: answered.message.messageId
    });
    const settledAnswered = await bus.settleInbox('coder', {
      onlyMessageIds: [answered.message.messageId]
    });
    expect(settledAnswered.moved.map((message) => message.messageId)).toEqual([
      answered.message.messageId
    ]);
    expect(settledAnswered.unanswered).toEqual([]);
    expect((await bus.getMessage(answered.message.messageId))?.status).toBe('settled');
  });

  it('enforces mention_only, moderator, and round_robin channel speaker valves', async () => {
    const bus = createMessagingBus();
    const mentionChannel = await bus.createChannel({
      channelId: 'chan-mention',
      name: 'Mentions',
      participantSeatIds: ['a', 'b', 'c'],
      speakerPolicy: { kind: 'mention_only' }
    });
    expect(mentionChannel.channelId).toBe('chan-mention');
    const m1 = await bus.postChannel({
      channelId: 'chan-mention',
      fromSeatId: 'a',
      body: 'hello @b',
      mentions: ['b', 'c', 'outsider']
    });
    expect(m1.sequence).toBe(1);
    expect(m1.wakeSeatIds).toEqual(['b', 'c']);
    const m2 = await bus.postChannel({
      channelId: 'chan-mention',
      fromSeatId: 'a',
      body: 'no mentions'
    });
    expect(m2.wakeSeatIds).toEqual([]);

    await bus.createChannel({
      channelId: 'chan-mod',
      name: 'Moderated',
      participantSeatIds: ['a', 'b', 'mod'],
      speakerPolicy: { kind: 'moderator', moderatorSeatId: 'mod' }
    });
    expect(
      (await bus.postChannel({ channelId: 'chan-mod', fromSeatId: 'a', body: 'update' }))
        .wakeSeatIds
    ).toEqual(['mod']);
    expect(
      (await bus.postChannel({ channelId: 'chan-mod', fromSeatId: 'mod', body: 'mod speaks' }))
        .wakeSeatIds
    ).toEqual([]);
    expect(
      (
        await bus.postChannel({
          channelId: 'chan-mod',
          fromSeatId: 'a',
          body: 'direct',
          mentions: ['b']
        })
      ).wakeSeatIds
    ).toEqual(['b']);

    await bus.createChannel({
      channelId: 'chan-rr',
      name: 'Round Robin',
      participantSeatIds: ['a', 'b', 'c'],
      speakerPolicy: { kind: 'round_robin', order: ['a', 'b', 'c'], maxRounds: 1 }
    });
    const r1 = await bus.postChannel({ channelId: 'chan-rr', fromSeatId: 'a', body: '1' });
    const r2 = await bus.postChannel({ channelId: 'chan-rr', fromSeatId: 'b', body: '2' });
    const r3 = await bus.postChannel({ channelId: 'chan-rr', fromSeatId: 'c', body: '3' });
    const r4 = await bus.postChannel({ channelId: 'chan-rr', fromSeatId: 'a', body: '4' });
    expect(r1.wakeSeatIds).toEqual(['b']);
    expect(r2.wakeSeatIds).toEqual(['c']);
    expect(r3.wakeSeatIds).toEqual([]);
    expect(r4.wakeSeatIds).toEqual([]);
    expect(r4.sequence).toBe(4);
    expect((await bus.readChannel('chan-rr', { afterSequence: 2 })).map((m) => m.sequence)).toEqual([
      3, 4
    ]);
    expect(await bus.getChannel('missing')).toBeNull();
    await expect(bus.getChannel('missing')).resolves.toBeNull();
    await expect(bus.readChannel('missing')).rejects.toThrow(OrchestrationNotFoundError);
    await expect(
      bus.createChannel({
        channelId: 'chan-mod',
        name: 'Dup',
        participantSeatIds: ['a'],
        speakerPolicy: { kind: 'mention_only' }
      })
    ).rejects.toThrow(OrchestrationConflictError);
    await expect(
      bus.createChannel({
        name: 'Bad',
        participantSeatIds: ['a'],
        speakerPolicy: { kind: 'unknown' } as never
      })
    ).rejects.toThrow(OrchestrationValidationError);
  });

  it('skips onHold seats from channel wakes and records skippedHeldSeatIds in result and event', async () => {
    const events: Array<{
      readonly kind: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }> = [];
    const bus = createMessagingBus({
      isSeatOnHold: (seatId) => seatId === 'b',
      emitEvent: (kind, payload) => {
        events.push({ kind, payload });
      }
    });
    await bus.createChannel({
      channelId: 'hold-channel',
      name: 'Hold Channel',
      participantSeatIds: ['a', 'b', 'c'],
      speakerPolicy: { kind: 'mention_only' }
    });
    const message = await bus.postChannel({
      channelId: 'hold-channel',
      fromSeatId: 'a',
      body: 'hello @b @c',
      mentions: ['b', 'c']
    });
    expect(message.wakeSeatIds).toEqual(['c']);
    expect(message.skippedHeldSeatIds).toEqual(['b']);
    const posted = events.find((event) => event.kind === 'channel_message_posted');
    expect(posted?.payload.skippedHeldSeatIds).toEqual(['b']);
  });
});

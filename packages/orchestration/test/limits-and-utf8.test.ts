import { describe, expect, it } from 'vitest';
import {
  MAX_BLACKBOARD_VALUE_BYTES,
  MAX_DEPENDS_ON_COUNT,
  MAX_MAIL_BODY_BYTES,
  MAX_TITLE_CHARS,
  OrchestrationValidationError,
  createMessagingBus,
  createTaskBoard,
  truncateUtf8Bytes
} from '../src/index.js';

describe('L3-A UTF-8 bounds and codepoint-safe truncation', () => {
  it('exports the standard limits and truncates without splitting UTF-16 surrogate pairs or multibyte codepoints', () => {
    expect(MAX_TITLE_CHARS).toBe(160);
    expect(MAX_DEPENDS_ON_COUNT).toBe(32);
    expect(MAX_MAIL_BODY_BYTES).toBe(64 * 1024);
    expect(MAX_BLACKBOARD_VALUE_BYTES).toBe(64 * 1024);

    const short = 'hello 世界';
    expect(truncateUtf8Bytes(short, 64)).toBe(short);

    const value = `prefix-${'你'.repeat(8)}-${'😀'.repeat(4)}`;
    const truncated = truncateUtf8Bytes(value, 20);
    expect(truncated.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(20);
    const chars = Array.from(truncated);
    expect(chars.every((ch) => ch === '…' || value.includes(ch))).toBe(true);
    expect(truncated).not.toContain('\uFFFD');
  });

  it('enforces task title, dependency count, and blackboard value bounds', async () => {
    const board = createTaskBoard();
    await expect(
      board.createTask({
        title: 'x'.repeat(MAX_TITLE_CHARS + 1),
        spec: 'Too long title'
      })
    ).rejects.toThrow(OrchestrationValidationError);

    const task = await board.createTask({ taskId: 'bounded', title: 'Valid', spec: 'Spec' });
    await expect(
      board.updateTask(task.taskId, { title: 'y'.repeat(MAX_TITLE_CHARS + 1) })
    ).rejects.toThrow(OrchestrationValidationError);

    const deps = Array.from({ length: MAX_DEPENDS_ON_COUNT + 1 }, (_, index) => `dep-${index}`);
    await expect(
      board.createTask({ taskId: 'too-many-deps', title: 'Deps', spec: 'Spec', deps })
    ).rejects.toThrow(OrchestrationValidationError);
    await expect(
      board.updateTask(task.taskId, { deps })
    ).rejects.toThrow(OrchestrationValidationError);

    await expect(
      board.putBlackboard({
        key: 'big',
        value: 'x'.repeat(MAX_BLACKBOARD_VALUE_BYTES + 1),
        authorSeatId: 'lead'
      })
    ).rejects.toThrow(OrchestrationValidationError);
    const exact = await board.putBlackboard({
      key: 'exact',
      value: 'x'.repeat(MAX_BLACKBOARD_VALUE_BYTES),
      authorSeatId: 'lead'
    });
    expect(exact.revision).toBe(1);
  });

  it('enforces mail and channel body byte bounds', async () => {
    const bus = createMessagingBus();
    const tooLarge = 'x'.repeat(MAX_MAIL_BODY_BYTES + 1);
    await expect(
      bus.sendMail({
        fromSeatId: 'a',
        toSeatId: 'b',
        act: 'inform',
        subject: 'Too big',
        body: tooLarge
      })
    ).rejects.toThrow(OrchestrationValidationError);
    await bus.createChannel({
      channelId: 'bounded-channel',
      name: 'Bounded',
      participantSeatIds: ['a', 'b'],
      speakerPolicy: { kind: 'mention_only' }
    });
    await expect(
      bus.postChannel({
        channelId: 'bounded-channel',
        fromSeatId: 'a',
        body: tooLarge
      })
    ).rejects.toThrow(OrchestrationValidationError);
    const accepted = await bus.sendMail({
      fromSeatId: 'a',
      toSeatId: 'b',
      act: 'inform',
      subject: 'Exact',
      body: 'x'.repeat(MAX_MAIL_BODY_BYTES)
    });
    expect(accepted.message.body.length).toBe(MAX_MAIL_BODY_BYTES);
  });
});

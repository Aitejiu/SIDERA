import { randomUUID } from 'node:crypto';
import {
  AgentValidationError,
  type AgentAttachment,
  type QueuedAgentInput,
  type QueuedAgentInputPatch,
  type RuntimePromptImage
} from '../contracts/index.js';

export interface EnqueueAgentInput {
  readonly text: string;
  readonly attachments?: readonly AgentAttachment[];
  readonly images?: readonly RuntimePromptImage[];
}

function cloneQueuedInput(input: QueuedAgentInput): QueuedAgentInput {
  return {
    ...input,
    ...(input.attachments ? { attachments: [...input.attachments] } : {}),
    ...(input.images ? { images: [...input.images] } : {})
  };
}

export class InputQueue {
  private readonly items: QueuedAgentInput[];

  constructor(initial: readonly QueuedAgentInput[] = []) {
    this.items = initial.map(cloneQueuedInput);
  }

  list(): readonly QueuedAgentInput[] {
    return this.items.map(cloneQueuedInput);
  }

  size(): number {
    return this.items.length;
  }

  enqueue(input: EnqueueAgentInput): QueuedAgentInput {
    const item: QueuedAgentInput = {
      queueId: `queue-${randomUUID()}`,
      text: input.text,
      ...(input.attachments && input.attachments.length > 0
        ? { attachments: [...input.attachments] }
        : {}),
      ...(input.images && input.images.length > 0 ? { images: [...input.images] } : {}),
      enqueuedAt: new Date().toISOString()
    };
    this.items.push(item);
    return cloneQueuedInput(item);
  }

  update(queueId: string, patch: QueuedAgentInputPatch): QueuedAgentInput | null {
    const index = this.items.findIndex((item) => item.queueId === queueId);
    if (index === -1) return null;
    const existing = this.items[index]!;
    if (patch.text !== undefined && typeof patch.text !== 'string') {
      throw new AgentValidationError('Queued input text must be a string');
    }
    const next: QueuedAgentInput = {
      ...existing,
      ...(patch.text !== undefined ? { text: patch.text } : {}),
      ...(patch.attachments !== undefined ? { attachments: [...patch.attachments] } : {}),
      ...(patch.images !== undefined ? { images: [...patch.images] } : {})
    };
    this.items[index] = next;
    return cloneQueuedInput(next);
  }

  withdraw(queueId: string): boolean {
    const index = this.items.findIndex((item) => item.queueId === queueId);
    if (index === -1) return false;
    this.items.splice(index, 1);
    return true;
  }

  shift(): QueuedAgentInput | undefined {
    const next = this.items.shift();
    return next ? cloneQueuedInput(next) : undefined;
  }

  clear(): void {
    this.items.length = 0;
  }
}

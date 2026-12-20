import { randomUUID } from 'node:crypto';
import {
  MAX_MAIL_BODY_BYTES,
  OrchestrationConflictError,
  OrchestrationNotFoundError,
  OrchestrationValidationError,
  type ChannelDefinition,
  type ChannelMessage,
  type ChannelSpeakerPolicy,
  type CreateChannelInput,
  type MailMessage,
  type MessageAct,
  type MessagingBus,
  type OrchestrationStorePort,
  type PostChannelInput,
  type SendMailInput,
  type SendMailResult,
  type SettleInboxOptions,
  type SettledInboxResult
} from '../../contracts/index.js';

export interface BusSnapshot {
  readonly messages: readonly MailMessage[];
  readonly channels: Readonly<Record<string, ChannelDefinition>>;
  readonly channelMessages: Readonly<Record<string, readonly ChannelMessage[]>>;
}

export interface BusPersistence {
  load(): BusSnapshot | Promise<BusSnapshot>;
  save(snapshot: BusSnapshot): void | Promise<void>;
}

export interface MessagingBusOptions {
  readonly maxAutonomousHops?: number;
  readonly initialState?: Partial<BusSnapshot>;
  readonly persistence?: BusPersistence;
  readonly store?: OrchestrationStorePort;
  readonly runId?: string;
  readonly isSeatOnHold?: (seatId: string) => boolean | Promise<boolean>;
  readonly emitEvent?: (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ) => void | Promise<void>;
}

interface MutableBusSnapshot {
  messages: MailMessage[];
  channels: Record<string, ChannelDefinition>;
  channelMessages: Record<string, ChannelMessage[]>;
}

const MESSAGE_ACTS = new Set<MessageAct>([
  'request',
  'query',
  'propose',
  'inform',
  'agree',
  'refuse',
  'done',
  'note'
]);

function cloneMessage(message: MailMessage): MailMessage {
  return { ...message };
}

function cloneChannel(channel: ChannelDefinition): ChannelDefinition {
  return {
    ...channel,
    participantSeatIds: [...channel.participantSeatIds],
    speakerPolicy: {
      ...channel.speakerPolicy,
      ...(channel.speakerPolicy.kind === 'round_robin' && channel.speakerPolicy.order
        ? { order: [...channel.speakerPolicy.order] }
        : {})
    } as ChannelSpeakerPolicy
  };
}

function cloneChannelMessage(message: ChannelMessage): ChannelMessage {
  return {
    ...message,
    mentions: [...message.mentions],
    wakeSeatIds: [...message.wakeSeatIds],
    skippedHeldSeatIds: [...(message.skippedHeldSeatIds ?? [])]
  };
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OrchestrationValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function validatePolicy(policy: ChannelSpeakerPolicy): void {
  if (!policy || typeof policy !== 'object') {
    throw new OrchestrationValidationError('speakerPolicy is required');
  }
  if (policy.kind === 'mention_only') return;
  if (policy.kind === 'moderator') {
    requireNonEmpty(policy.moderatorSeatId, 'speakerPolicy.moderatorSeatId');
    return;
  }
  if (policy.kind === 'round_robin') {
    if (
      policy.maxRounds !== undefined &&
      (!Number.isInteger(policy.maxRounds) || policy.maxRounds < 1)
    ) {
      throw new OrchestrationValidationError('speakerPolicy.maxRounds must be an integer >= 1');
    }
    if (policy.order !== undefined) {
      for (const seatId of policy.order) requireNonEmpty(seatId, 'speakerPolicy.order[]');
    }
    return;
  }
  throw new OrchestrationValidationError(
    `Unsupported speakerPolicy kind: ${String((policy as { kind?: unknown }).kind)}`
  );
}

function defaultStorePersistence(
  store: OrchestrationStorePort,
  runId: string
): BusPersistence {
  return {
    async load(): Promise<BusSnapshot> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      const seatIds = new Set<string>(Object.keys(state.seats));
      if (store.listMailboxSeatIds) {
        for (const seatId of await store.listMailboxSeatIds(runId)) seatIds.add(seatId);
      }
      const messageById = new Map<string, MailMessage>();
      for (const seatId of seatIds) {
        for (const message of await store.loadMailbox(runId, seatId)) {
          messageById.set(message.messageId, message);
        }
      }
      const channels: Record<string, ChannelDefinition> = { ...state.channels };
      const channelMessages: Record<string, ChannelMessage[]> = {};
      for (const channelId of Object.keys(channels)) {
        channelMessages[channelId] = [...(await store.loadChannel(runId, channelId))];
      }
      return {
        messages: [...messageById.values()],
        channels,
        channelMessages
      };
    },
    async save(snapshot: BusSnapshot): Promise<void> {
      const state = await store.loadRunState(runId);
      if (!state) throw new OrchestrationNotFoundError(`Run not found: ${runId}`);
      await store.saveRunState(runId, {
        ...state,
        channels: snapshot.channels,
        updatedAt: new Date().toISOString()
      });
      const mailboxes = new Map<string, MailMessage[]>();
      for (const message of snapshot.messages) {
        const list = mailboxes.get(message.toSeatId) ?? [];
        list.push(message);
        mailboxes.set(message.toSeatId, list);
      }
      for (const [seatId, messages] of mailboxes) {
        await store.saveMailbox(runId, seatId, messages);
      }
      for (const channelId of Object.keys(snapshot.channels)) {
        await store.saveChannel(
          runId,
          channelId,
          snapshot.channels[channelId] ?? null,
          snapshot.channelMessages[channelId] ?? []
        );
      }
    }
  };
}

export function createMessagingBus(options: MessagingBusOptions = {}): MessagingBus {
  const maxAutonomousHops = options.maxAutonomousHops ?? 8;
  if (!Number.isInteger(maxAutonomousHops) || maxAutonomousHops < 0) {
    throw new OrchestrationValidationError('maxAutonomousHops must be an integer >= 0');
  }
  const persistence =
    options.persistence ??
    (options.store && options.runId
      ? defaultStorePersistence(options.store, options.runId)
      : null);

  let localSnapshot: MutableBusSnapshot = {
    messages: [...(options.initialState?.messages ?? [])],
    channels: { ...(options.initialState?.channels ?? {}) },
    channelMessages: Object.fromEntries(
      Object.entries(options.initialState?.channelMessages ?? {}).map(([key, value]) => [
        key,
        [...value]
      ])
    )
  };

  let lock: Promise<void> = Promise.resolve();
  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const previous = lock;
    let release: () => void = () => {};
    lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const loadSnapshot = async (): Promise<MutableBusSnapshot> => {
    if (persistence) {
      const loaded = await persistence.load();
      return {
        messages: loaded.messages.map(cloneMessage),
        channels: Object.fromEntries(
          Object.entries(loaded.channels).map(([id, channel]) => [id, cloneChannel(channel)])
        ),
        channelMessages: Object.fromEntries(
          Object.entries(loaded.channelMessages).map(([id, messages]) => [
            id,
            messages.map(cloneChannelMessage)
          ])
        )
      };
    }
    return {
      messages: localSnapshot.messages.map(cloneMessage),
      channels: Object.fromEntries(
        Object.entries(localSnapshot.channels).map(([id, channel]) => [id, cloneChannel(channel)])
      ),
      channelMessages: Object.fromEntries(
        Object.entries(localSnapshot.channelMessages).map(([id, messages]) => [
          id,
          messages.map(cloneChannelMessage)
        ])
      )
    };
  };

  const saveSnapshot = async (snapshot: MutableBusSnapshot): Promise<void> => {
    if (persistence) {
      await persistence.save(snapshot);
    } else {
      localSnapshot = snapshot;
    }
  };

  const emit = async (
    kind: string,
    payload: Readonly<Record<string, unknown>>
  ): Promise<void> => {
    if (options.emitEvent) {
      await options.emitEvent(kind, payload);
    }
  };

  const readInboxImpl = async (
    seatId: string,
    inboxOptions?: { readonly includeSettled?: boolean }
  ): Promise<readonly MailMessage[]> => {
    const snapshot = await loadSnapshot();
    const includeSettled = inboxOptions?.includeSettled === true;
    return snapshot.messages
      .filter(
        (message) =>
          message.toSeatId === seatId &&
          (message.status === 'active' || (includeSettled && message.status === 'settled'))
      )
      .map(cloneMessage);
  };

  const readChannelImpl = async (
    channelId: string,
    readOptions?: { readonly afterSequence?: number }
  ): Promise<readonly ChannelMessage[]> => {
    const snapshot = await loadSnapshot();
    if (!snapshot.channels[channelId]) {
      throw new OrchestrationNotFoundError(`Channel not found: ${channelId}`);
    }
    const messages = snapshot.channelMessages[channelId] ?? [];
    const after = readOptions?.afterSequence;
    return messages
      .filter((message) => after === undefined || message.sequence > after)
      .map(cloneChannelMessage);
  };

  return {
    async sendMail(input: SendMailInput): Promise<SendMailResult> {
      return withLock(async () => {
        const fromSeatId = requireNonEmpty(input.fromSeatId, 'fromSeatId');
        const toSeatId = requireNonEmpty(input.toSeatId, 'toSeatId');
        if (!MESSAGE_ACTS.has(input.act)) {
          throw new OrchestrationValidationError(`Unsupported message act: ${String(input.act)}`);
        }
        if (typeof input.subject !== 'string') {
          throw new OrchestrationValidationError('subject must be a string');
        }
        if (typeof input.body !== 'string') {
          throw new OrchestrationValidationError('body must be a string');
        }
        if (Buffer.byteLength(input.body, 'utf8') > MAX_MAIL_BODY_BYTES) {
          throw new OrchestrationValidationError(
            `Mail body exceeds maximum size of ${MAX_MAIL_BODY_BYTES} bytes`
          );
        }
        const snapshot = await loadSnapshot();

        if (input.act !== 'note' && input.sendKey !== undefined) {
          const existing = snapshot.messages.find(
            (message) =>
              message.status === 'active' &&
              message.act !== 'note' &&
              message.fromSeatId === fromSeatId &&
              message.toSeatId === toSeatId &&
              message.sendKey === input.sendKey
          );
          if (existing) {
            return { duplicate: true, message: cloneMessage(existing) };
          }
        }

        let parent: MailMessage | undefined;
        if (input.inReplyTo !== undefined) {
          parent = snapshot.messages.find((message) => message.messageId === input.inReplyTo);
          if (!parent) {
            throw new OrchestrationNotFoundError(`Parent message not found: ${input.inReplyTo}`);
          }
        }

        const isHumanOrigin = input.isHumanOrigin === true;
        const hops = isHumanOrigin ? 0 : parent ? parent.hops + 1 : 0;
        const conversationId =
          input.conversationId ?? parent?.conversationId ?? `conv-${randomUUID()}`;
        const requiresReply =
          input.act === 'request' || input.act === 'query' || input.act === 'propose';
        const createdAt = new Date().toISOString();
        const hopLimitExceeded = hops > maxAutonomousHops;
        const message: MailMessage = {
          messageId: `msg-${randomUUID()}`,
          fromSeatId,
          toSeatId,
          act: input.act,
          subject: input.subject,
          body: input.body,
          requiresReply,
          hops,
          ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
          conversationId,
          ...(input.sendKey !== undefined ? { sendKey: input.sendKey } : {}),
          isHumanOrigin,
          status: hopLimitExceeded ? 'refused' : 'active',
          createdAt
        };

        snapshot.messages.push(message);
        await saveSnapshot(snapshot);
        if (hopLimitExceeded) {
          await emit('mail_hop_limit_exceeded', {
            message,
            hops,
            maxAutonomousHops
          });
          return { hopLimitExceeded: true, hops, message: cloneMessage(message) };
        }
        await emit('mail_sent', { message });
        return { message: cloneMessage(message) };
      });
    },

    async listInbox(
      seatId: string,
      inboxOptions?: { readonly includeSettled?: boolean }
    ): Promise<readonly MailMessage[]> {
      return withLock(async () => readInboxImpl(seatId, inboxOptions));
    },

    async readInbox(
      seatId: string,
      inboxOptions?: { readonly includeSettled?: boolean }
    ): Promise<readonly MailMessage[]> {
      return withLock(async () => readInboxImpl(seatId, inboxOptions));
    },

    async getMessage(messageId: string): Promise<MailMessage | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const message = snapshot.messages.find((entry) => entry.messageId === messageId);
        return message ? cloneMessage(message) : null;
      });
    },

    async listMessages(): Promise<readonly MailMessage[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return snapshot.messages.map(cloneMessage);
      });
    },

    async settleInbox(
      seatId: string,
      settleOptions?: SettleInboxOptions
    ): Promise<SettledInboxResult> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const cutoff = settleOptions?.beforeTimestamp ?? Number.POSITIVE_INFINITY;
        const onlyIds =
          settleOptions?.onlyMessageIds !== undefined
            ? settleOptions.onlyMessageIds instanceof Set
              ? settleOptions.onlyMessageIds
              : new Set(settleOptions.onlyMessageIds)
            : null;
        const settledAt = new Date().toISOString();
        const moved: MailMessage[] = [];
        const kept: MailMessage[] = [];
        const updatedMessages: MailMessage[] = [];
        for (const message of snapshot.messages) {
          if (message.toSeatId !== seatId || message.status !== 'active') {
            updatedMessages.push(message);
            continue;
          }
          const withinTime = Date.parse(message.createdAt) <= cutoff;
          const selected = onlyIds === null || onlyIds.has(message.messageId);
          if (withinTime && selected) {
            const settled: MailMessage = { ...message, status: 'settled', settledAt };
            updatedMessages.push(settled);
            moved.push(settled);
          } else {
            updatedMessages.push(message);
            kept.push(message);
          }
        }
        snapshot.messages.splice(0, snapshot.messages.length, ...updatedMessages);
        const unanswered = moved.filter(
          (message) =>
            (message.act === 'request' || message.act === 'query' || message.act === 'propose') &&
            !snapshot.messages.some(
              (candidate) =>
                candidate.fromSeatId === seatId && candidate.inReplyTo === message.messageId
            )
        );
        await saveSnapshot(snapshot);
        await emit('inbox_settled', {
          seatId,
          movedCount: moved.length,
          keptCount: kept.length,
          unansweredCount: unanswered.length
        });
        return {
          seatId,
          moved: moved.map(cloneMessage),
          kept: kept.map(cloneMessage),
          unanswered: unanswered.map(cloneMessage)
        };
      });
    },

    async createChannel(input: CreateChannelInput): Promise<ChannelDefinition> {
      return withLock(async () => {
        const name = requireNonEmpty(input.name, 'name');
        if (!Array.isArray(input.participantSeatIds)) {
          throw new OrchestrationValidationError('participantSeatIds must be an array');
        }
        const participantSeatIds = uniqueStrings(
          input.participantSeatIds.map((seatId) => requireNonEmpty(seatId, 'participantSeatIds[]'))
        );
        validatePolicy(input.speakerPolicy);
        const channelId = input.channelId ?? `chan-${randomUUID()}`;
        requireNonEmpty(channelId, 'channelId');
        const snapshot = await loadSnapshot();
        if (snapshot.channels[channelId]) {
          throw new OrchestrationConflictError(`Channel already exists: ${channelId}`);
        }
        const channel: ChannelDefinition = {
          channelId,
          name,
          participantSeatIds,
          speakerPolicy: input.speakerPolicy,
          createdAt: new Date().toISOString()
        };
        snapshot.channels[channelId] = channel;
        snapshot.channelMessages[channelId] = [];
        await saveSnapshot(snapshot);
        await emit('channel_created', { channel });
        return cloneChannel(channel);
      });
    },

    async getChannel(channelId: string): Promise<ChannelDefinition | null> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        const channel = snapshot.channels[channelId];
        return channel ? cloneChannel(channel) : null;
      });
    },

    async listChannels(): Promise<readonly ChannelDefinition[]> {
      return withLock(async () => {
        const snapshot = await loadSnapshot();
        return Object.values(snapshot.channels).map(cloneChannel);
      });
    },

    async postChannel(input: PostChannelInput): Promise<ChannelMessage> {
      return withLock(async () => {
        const fromSeatId = requireNonEmpty(input.fromSeatId, 'fromSeatId');
        if (typeof input.body !== 'string') {
          throw new OrchestrationValidationError('body must be a string');
        }
        if (Buffer.byteLength(input.body, 'utf8') > MAX_MAIL_BODY_BYTES) {
          throw new OrchestrationValidationError(
            `Channel message body exceeds maximum size of ${MAX_MAIL_BODY_BYTES} bytes`
          );
        }
        const snapshot = await loadSnapshot();
        const channel = snapshot.channels[input.channelId];
        if (!channel) {
          throw new OrchestrationNotFoundError(`Channel not found: ${input.channelId}`);
        }
        const existing = snapshot.channelMessages[input.channelId] ?? [];
        const mentions = uniqueStrings(
          (input.mentions ?? []).map((seatId) => requireNonEmpty(seatId, 'mentions[]'))
        );
        const isHumanOrigin = input.isHumanOrigin === true;
        const participantSet = new Set(channel.participantSeatIds);
        let wakeSeatIds: string[] = [];
        const policy = channel.speakerPolicy;
        if (policy.kind === 'mention_only') {
          wakeSeatIds = mentions.filter(
            (seatId) => participantSet.has(seatId) && seatId !== fromSeatId
          );
        } else if (policy.kind === 'moderator') {
          if (mentions.length > 0) {
            wakeSeatIds = mentions.filter(
              (seatId) => participantSet.has(seatId) && seatId !== fromSeatId
            );
          } else if (fromSeatId !== policy.moderatorSeatId) {
            wakeSeatIds = [policy.moderatorSeatId];
          }
        } else {
          const order = policy.order ?? channel.participantSeatIds;
          const limit = (policy.maxRounds ?? 3) * order.length;
          const autonomousCount =
            existing.filter((message) => !message.isHumanOrigin).length +
            (isHumanOrigin ? 0 : 1);
          if (order.length > 0 && autonomousCount < limit) {
            const currentIndex = order.indexOf(fromSeatId);
            let nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % order.length;
            if (order.length > 1 && order[nextIndex] === fromSeatId) {
              nextIndex = (nextIndex + 1) % order.length;
            }
            const candidate = order[nextIndex];
            if (candidate !== undefined) wakeSeatIds = [candidate];
          }
        }
        const skippedHeldSeatIds: string[] = [];
        const deliverableWakeSeatIds: string[] = [];
        for (const seatId of wakeSeatIds) {
          const held = options.isSeatOnHold ? await options.isSeatOnHold(seatId) : false;
          if (held) skippedHeldSeatIds.push(seatId);
          else deliverableWakeSeatIds.push(seatId);
        }
        const message: ChannelMessage = {
          channelId: input.channelId,
          sequence: existing.length + 1,
          messageId: `cmsg-${randomUUID()}`,
          fromSeatId,
          body: input.body,
          mentions,
          isHumanOrigin,
          wakeSeatIds: deliverableWakeSeatIds,
          skippedHeldSeatIds,
          createdAt: new Date().toISOString()
        };
        snapshot.channelMessages[input.channelId] = [...existing, message];
        await saveSnapshot(snapshot);
        await emit('channel_message_posted', { message, skippedHeldSeatIds });
        return cloneChannelMessage(message);
      });
    },

    async readChannel(
      channelId: string,
      readOptions?: { readonly afterSequence?: number }
    ): Promise<readonly ChannelMessage[]> {
      return withLock(async () => readChannelImpl(channelId, readOptions));
    },

    async listChannelMessages(
      channelId: string,
      readOptions?: { readonly afterSequence?: number }
    ): Promise<readonly ChannelMessage[]> {
      return withLock(async () => readChannelImpl(channelId, readOptions));
    }
  };
}

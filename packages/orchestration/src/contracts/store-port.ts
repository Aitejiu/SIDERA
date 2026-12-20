import type {
  ChannelDefinition,
  ChannelMessage,
  MailMessage,
  OrchestrationEvent,
  OrchestrationRunState
} from './types.js';

export interface ReadEventsOptions {
  readonly afterSeq?: number;
}

export interface OrchestrationStorePort {
  saveRunState(runId: string, state: OrchestrationRunState): Promise<void>;
  loadRunState(runId: string): Promise<OrchestrationRunState | null>;
  listRuns(): Promise<readonly OrchestrationRunState[]>;
  deleteRun(runId: string): Promise<void>;

  appendEvent(runId: string, event: OrchestrationEvent): Promise<void>;
  readEvents(runId: string, options?: ReadEventsOptions): Promise<readonly OrchestrationEvent[]>;

  readReceipt(runId: string, commandId: string): Promise<unknown | null>;
  saveReceipt(runId: string, commandId: string, receipt: unknown): Promise<void>;

  saveMailbox(runId: string, seatId: string, messages: readonly MailMessage[]): Promise<void>;
  loadMailbox(runId: string, seatId: string): Promise<readonly MailMessage[]>;
  listMailboxSeatIds?(runId: string): Promise<readonly string[]>;

  saveChannel(
    runId: string,
    channelId: string,
    definition: ChannelDefinition | null,
    messages: readonly ChannelMessage[]
  ): Promise<void>;
  loadChannel(runId: string, channelId: string): Promise<readonly ChannelMessage[]>;
}

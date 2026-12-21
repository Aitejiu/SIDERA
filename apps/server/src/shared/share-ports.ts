export interface ShareCreateInput {
  readonly chatId: string;
  readonly mode?: 'selected_turns' | 'summary_and_index';
  readonly turnNumbers?: readonly number[];
  readonly selectedTurns?: readonly number[];
  readonly selectedTurnIndices?: readonly number[];
  readonly targetKind?: 'chat' | 'demand_brief' | 'task' | 'blackboard';
  readonly targetChatId?: string;
  readonly targetId?: string;
  readonly demandId?: string;
  readonly spaceId?: string;
  readonly deliveryMode?: 'stage_draft' | 'send_now';
  readonly title?: string;
  readonly generateSummary?: boolean;
  readonly summaryMarkdown?: string;
  readonly searchable?: boolean;
  readonly note?: string;
  readonly project?: string;
  readonly taskId?: string;
  readonly createTargetChat?: {
    readonly roleId?: string;
    readonly directory?: string | null;
  };
  readonly createTask?: {
    readonly title?: string;
    readonly category?: string;
    readonly goalSummary?: string;
  };
  readonly operationId?: string;
}

export interface SharePreviewInput {
  readonly chatId: string;
  readonly generateSummary?: boolean;
}

export interface ShareCreateResult {
  readonly shareId: string;
  readonly id: string;
  readonly chatId: string;
  readonly mode: 'selected_turns' | 'summary_and_index';
  readonly targetKind: 'chat' | 'demand_brief' | 'task' | 'blackboard';
  readonly targetId: string;
  readonly deliveryMode: 'stage_draft' | 'send_now';
  readonly envelope: string;
  readonly title: string;
  readonly turnNumbers: readonly number[];
  readonly summaryMarkdown: string | null;
  readonly delivered: boolean;
  readonly staged: boolean;
  readonly createdAt: string;
  readonly share: Record<string, unknown>;
  readonly target?: Record<string, unknown>;
  readonly targetChatId?: string | null;
  readonly deliveredChatId?: string | null;
  readonly stagedEnvelopeMarkdown?: string;
  readonly task?: Record<string, unknown>;
}

export interface ShareCliPort {
  previewShare(input: SharePreviewInput): Promise<Record<string, unknown>>;
  createShare(input: ShareCreateInput): Promise<ShareCreateResult>;
}

export interface TaskSharePort {
  createTaskFromShare(input: {
    readonly project: string;
    readonly title: string;
    readonly category?: string;
    readonly goalSummary?: string;
    readonly sourceChatId?: string;
    readonly shareId?: string;
    readonly envelope?: string;
  }): Promise<Record<string, unknown>>;
}

export interface DemandBriefShareAttachment {
  readonly spaceId?: string;
  readonly demandId: string;
  readonly shareId: string;
  readonly envelope: string;
  readonly title?: string;
  readonly createdAt: string;
}

export interface DemandBriefShareResult {
  readonly spaceId: string;
  readonly demandId: string;
  readonly title: string;
  readonly briefMarkdown: string;
}

export interface DemandBriefSharePort {
  appendShareToDemand(input: DemandBriefShareAttachment): Promise<DemandBriefShareResult>;
}

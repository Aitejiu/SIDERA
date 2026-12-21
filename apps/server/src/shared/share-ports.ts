export interface ShareCreateInput {
  readonly chatId: string;
  readonly mode?: 'selected_turns' | 'summary_and_index';
  readonly turnNumbers?: readonly number[];
  readonly selectedTurns?: readonly number[];
  readonly targetKind?: 'chat' | 'demand_brief';
  readonly targetChatId?: string;
  readonly targetId?: string;
  readonly demandId?: string;
  readonly spaceId?: string;
  readonly deliveryMode?: 'stage_draft' | 'send_now';
  readonly title?: string;
  readonly generateSummary?: boolean;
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
  readonly targetKind: 'chat' | 'demand_brief';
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
}

export interface ShareCliPort {
  previewShare(input: SharePreviewInput): Promise<Record<string, unknown>>;
  createShare(input: ShareCreateInput): Promise<ShareCreateResult>;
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

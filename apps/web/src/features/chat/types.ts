export interface ModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

export interface ThinkingSelection {
  readonly variant: string;
}

export type ExecutionState =
  | 'preparing'
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'unknown';

export interface NativeSessionRef {
  readonly runtimeId: string;
  readonly sessionId: string;
}

export interface ChatSummary {
  readonly chatId: string;
  readonly roleId: string;
  readonly title: string;
  readonly directory?: string;
  readonly status: 'active' | 'archived';
  readonly queuePaused: boolean;
  readonly settings: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
  };
  readonly revision: number;
  readonly currentInputId?: string;
  readonly currentExecutionId?: string;
  readonly currentExecutionState?: ExecutionState;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ChatInputStatus =
  | 'pending'
  | 'preparing'
  | 'accepted'
  | 'waiting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'unknown'
  | 'withdrawn'
  | 'rejected';

export interface ChatInput {
  readonly inputId: string;
  readonly chatId: string;
  readonly kind: 'message' | 'directory_command';
  readonly text: string;
  readonly status: ChatInputStatus;
  readonly queueOrder: number;
  readonly revision: number;
  readonly operationId?: string;
  readonly executionId?: string;
  readonly attemptOfInputId?: string;
  readonly reasonCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ChatRecord {
  readonly chatId: string;
  readonly sequence: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly executionId?: string;
  readonly runtimeSequence?: number;
  readonly createdAt: string;
}

export interface ChatRecordsPage {
  readonly records: readonly ChatRecord[];
  readonly nextSequence: number;
  readonly hasMore: boolean;
}

export interface ExecutionSnapshot {
  readonly contractVersion: string;
  readonly executionId: string;
  readonly runtimeId: string;
  readonly state: ExecutionState;
  readonly requestedModel: ModelSelection;
  readonly reportedModel?: ModelSelection;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly lastEventSequence: number;
  readonly reasonCode?: string;
}

export interface RoleSummary {
  readonly roleId: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly revision: number;
  readonly archived: boolean;
  readonly runtimeConfigId?: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RuntimeConfigSummary {
  readonly runtimeConfigId: string;
  readonly name: string;
  readonly runtimeId?: string;
  readonly revision: number;
  readonly archived: boolean;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly credentialIds: readonly string[];
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

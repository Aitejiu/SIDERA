import type { AgentProfile } from './assets.js';
import type {
  AgentCompactionResult,
  AgentUserQuestionItem,
  HandoffAppliedDetails,
  TurnExecutionResult,
  UserQuestionAnswers
} from './agent.js';
import type {
  AgentAttachment,
  LedgerEntry,
  SessionState,
  SessionStorePort
} from './session-store.js';
import type { SecretStorePort } from './secret-store.js';
import type {
  RuntimeCompactionMountConfig,
  RuntimeId,
  RuntimeMcpServerConfig,
  RuntimePermissionMode,
  RuntimePromptImage,
  RuntimeSessionPort,
  RuntimeSkillMountEntry,
  RuntimeStaticCapabilities
} from './runtime.js';

export interface BeforeMountPluginContext {
  readonly sessionId: string;
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  readonly profile: AgentProfile;
  readonly state: SessionState;
  readonly secretStore: SecretStorePort;
  readonly sessionStore: SessionStorePort;
  readonly runtimeCapabilities?: RuntimeStaticCapabilities;
  readonly env: Record<string, string | null>;
  readonly appendSystemPrompts: string[];
  readonly mcpServers: RuntimeMcpServerConfig[];
  readonly skills: RuntimeSkillMountEntry[];
  readonly permissions: {
    mode?: RuntimePermissionMode;
    readonly disallowedTools: string[];
    readonly writablePaths: string[];
  };
  nativeAutoMemory?: 'inherit' | 'off';
  compaction?: RuntimeCompactionMountConfig;
  appendSystemPrompt(text: string): void;
  addMcpServer(server: RuntimeMcpServerConfig): void;
  addSkill(entry: RuntimeSkillMountEntry): void;
  setEnv(key: string, value: string | null): void;
  setNativeAutoMemory(value: 'off'): void;
  setCompaction(compaction: RuntimeCompactionMountConfig): void;
  waitForUserQuestion?(input: {
    readonly requestId: string;
    readonly questions: readonly AgentUserQuestionItem[];
    readonly signal?: AbortSignal;
  }): Promise<UserQuestionAnswers>;
}

export interface PromptEnvelope {
  readonly text: string;
  readonly images?: readonly RuntimePromptImage[];
}

export interface BeforePromptPluginContext {
  readonly sessionId: string;
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  readonly turnNumber: number;
  readonly cleanUserText: string;
  readonly outgoingText: string;
  readonly images: readonly RuntimePromptImage[];
  readonly attachments?: readonly AgentAttachment[];
  readonly runtimeSession: RuntimeSessionPort;
  readonly runtimeCapabilities?: RuntimeStaticCapabilities;
  readonly state: SessionState;
  readonly profile: AgentProfile;
  readonly ledger: readonly LedgerEntry[];
  readonly emitHandoffApplied?: (details: HandoffAppliedDetails) => void;
}

export interface AfterTurnPluginContext {
  readonly sessionId: string;
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  readonly turn: TurnExecutionResult;
  readonly state: SessionState;
  readonly profile: AgentProfile;
  readonly runtimeSession: RuntimeSessionPort;
  readonly sessionStore: SessionStorePort;
  readonly secretStore: SecretStorePort;
  readonly ledger: readonly LedgerEntry[];
  compact(options?: {
    readonly customPrompt?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AgentCompactionResult>;
}

export interface DisposePluginContext {
  readonly sessionId: string;
}

export interface AgentPlugin {
  readonly id: string;
  onBeforeMount?(ctx: BeforeMountPluginContext): void | Promise<void>;
  onBeforePrompt?(
    ctx: BeforePromptPluginContext
  ): PromptEnvelope | void | Promise<PromptEnvelope | void>;
  onAfterTurn?(ctx: AfterTurnPluginContext): void | Promise<void>;
  onDispose?(ctx: DisposePluginContext): void | Promise<void>;
}

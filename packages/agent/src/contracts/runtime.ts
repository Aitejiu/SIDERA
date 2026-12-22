export type MaybePromise<T> = T | Promise<T>;

export type RuntimeId = string;
export type RuntimePlatform = 'darwin' | 'linux' | 'win32';
export type McpTransportKind = 'stdio' | 'http';

export interface RuntimeBrandInfo {
  readonly name: string;
  readonly icon: string;
  readonly icons?: {
    readonly light: string;
    readonly dark: string;
  };
}

export interface RuntimeStaticCapabilities {
  readonly steer?: boolean;
  readonly images?: boolean;
  readonly manualCompaction?: boolean;
  readonly stopTask?: boolean;
  readonly fileChanges?: boolean;
  readonly nativeSessionFile?: boolean;
  readonly sideQuestion?: boolean;
  readonly ephemeral?: boolean;
  readonly upgrade?: boolean;
  readonly historyInjection: boolean;
  readonly mcpTransports: readonly McpTransportKind[];
  readonly supportsMcpCredentials: boolean;
  readonly supportsSystemPromptReplace: boolean;
  readonly supportsAppendSystemPrompt: boolean;
  readonly supportsNativeReadOnly: boolean;
  readonly supportsSandboxReadOnlyFallback: boolean;
}

export interface RuntimeDescriptor {
  readonly id: RuntimeId;
  readonly brand: RuntimeBrandInfo;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly suggestedMinVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly supportsCrossCwdResume: boolean;
  readonly supportsHistoryInjection: boolean;
}

export interface RuntimeProbeResult {
  readonly runtimeId: RuntimeId;
  readonly installed: boolean;
  readonly binaryPath?: string;
  readonly version?: string;
  readonly meetsMinVersion: boolean;
  readonly upgradeAdvice?: {
    readonly installedVersion: string;
    readonly suggestedMinVersion: string;
    readonly reason: string;
  } | null;
  readonly capabilities?: RuntimeStaticCapabilities;
}

export interface RuntimeConfiguredProvider {
  readonly providerId: string;
  readonly configured: boolean;
  readonly method?: string;
  readonly label?: string;
  readonly subscription?: boolean;
}

export interface RuntimeAuthStatus {
  readonly runtimeId: RuntimeId;
  readonly authenticated: boolean;
  readonly method?: string;
  readonly accountLabel?: string;
  readonly detail?: string;
  readonly trainingOptIn?: boolean;
  readonly configuredProviders?: readonly RuntimeConfiguredProvider[];
}

export interface RuntimeModelOptionDetail {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string;
}

export interface RuntimeModelEntry {
  readonly id: string;
  readonly label: string;
  readonly effortLevels?: readonly string[];
  readonly effortDetails?: readonly RuntimeModelOptionDetail[];
  readonly defaultEffort?: string;
  readonly serviceTiers?: readonly string[];
  readonly serviceTierDetails?: readonly RuntimeModelOptionDetail[];
  readonly defaultServiceTier?: string;
  readonly supportsImages?: boolean;
  readonly contextWindow?: number;
  readonly providerId?: string;
  readonly providerLabel?: string;
  readonly resolvedId?: string;
  readonly isDefault?: boolean;
  readonly disabledReason?: string;
  readonly effortUnavailableReason?: string;
}

export interface RuntimeQuotaWindow {
  readonly label: string;
  readonly remainingPercent?: number;
  readonly usedPercent?: number;
  readonly resetsAt?: string;
}

export interface RuntimeAccountUsage {
  readonly runtimeId: RuntimeId;
  readonly planName?: string;
  readonly windows: readonly RuntimeQuotaWindow[];
  readonly rawSummary?: Readonly<Record<string, unknown>>;
}

export interface RuntimeUpdateInfo {
  readonly runtimeId: RuntimeId;
  readonly currentVersion?: string;
  readonly latestVersion?: string;
  readonly updateAvailable: boolean;
  readonly channel?: string;
  readonly source?: string;
  readonly managedExternally?: boolean;
  readonly unavailableReason?: string;
}

export interface RuntimeUpgradeOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | null>>;
}

export interface RuntimeUpgradeResult {
  readonly runtimeId: RuntimeId;
  readonly kind: 'upgraded' | 'up_to_date' | 'failed' | 'unsupported';
  readonly previousVersion?: string;
  readonly installedVersion?: string;
  readonly reason?: string;
  readonly output?: string;
}

export interface RuntimeOpenStep {
  readonly seq: number;
  readonly method:
    | 'prepare'
    | 'initialize'
    | 'authenticate'
    | 'session/list'
    | 'session/new'
    | 'session/load'
    | 'session/resume'
    | 'session/fork'
    | 'session/set_model'
    | 'session/set_config_option'
    | 'session/set_mode'
    | 'extension';
  readonly durationMs: number;
  readonly timeoutMs?: number;
  readonly outcome: 'success' | 'refused' | 'cancelled' | 'error' | 'timed_out';
  readonly errorClass?: 'process_exit' | 'native_rpc' | 'timeout' | 'validation' | 'unknown';
  readonly page?: number;
  readonly count?: number;
  readonly hasNextCursor?: boolean;
  readonly rpcMs?: number;
  readonly confirmationMs?: number;
}

export interface RuntimeSideQuestionInput {
  readonly question: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RuntimeSideQuestionOutcome {
  readonly ok: boolean;
  readonly answer?: string;
  readonly reason?: string;
  readonly usage?: RuntimeTokenTotals;
  readonly mechanism: 'native_fork';
}

export type SideQuestionInput = RuntimeSideQuestionInput;
export type SideQuestionOutcome = RuntimeSideQuestionOutcome;

export type RuntimeAuthMountInput =
  | { readonly mode: 'native' }
  | {
      readonly mode: 'env';
      readonly credentials: Readonly<Record<string, string>>;
    };

export interface RuntimeCompactionMountConfig {
  readonly autoCompactTokenLimit?: number;
  readonly autoCompactPercent?: number;
  readonly customPrompt?: string;
}

export interface RuntimeInstructionMountInput {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly nativeAutoMemory?: 'inherit' | 'off';
  readonly compaction?: RuntimeCompactionMountConfig;
}

export interface RuntimeSkillMountEntry {
  readonly slug: string;
  readonly sourceDir: string;
}

export interface RuntimeSkillMountInput {
  readonly entries: readonly RuntimeSkillMountEntry[];
  readonly isolateAmbientSkills?: boolean;
}

export type RuntimeMcpServerConfig =
  | {
      readonly name: string;
      readonly transport: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly name: string;
      readonly transport: 'http';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface RuntimeMcpMountInput {
  readonly servers: readonly RuntimeMcpServerConfig[];
}

export type RuntimePermissionMode = 'full-access' | 'read-only' | 'inherit';

export interface RuntimePermissionMountInput {
  readonly mode?: RuntimePermissionMode;
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface RuntimeOpenSessionOptions {
  readonly runtimeId: RuntimeId;
  readonly cwd: string;
  readonly profileRoot: string;
  readonly additionalDirectories?: readonly string[];
  readonly providerId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly effortFallback?: 'lower' | 'any';
  readonly serviceTier?: string;
  readonly resume?: string;
  readonly fork?: { readonly through?: string };
  readonly name?: string;
  readonly auth?: RuntimeAuthMountInput;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly instructions?: RuntimeInstructionMountInput;
  readonly skills?: RuntimeSkillMountInput;
  readonly mcp?: RuntimeMcpMountInput;
  readonly permissions?: RuntimePermissionMountInput;
  readonly userQuestions?: 'host';
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly retainedBytes?: number;
  readonly endTurnProcessesOnAbort?: boolean;
  readonly ephemeral?: boolean;
  readonly maxTokens?: number;
  readonly onOpenStep?: (step: RuntimeOpenStep) => void;
}

export interface RuntimePromptImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface RuntimePromptOptions {
  readonly inputId?: string;
  readonly images?: readonly RuntimePromptImage[];
}

export interface RuntimeSessionControlOutcome {
  readonly accepted: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface RuntimeCompactionCheckpoint {
  readonly summaryText: string | null;
  readonly visibility: 'plaintext' | 'encrypted_or_opaque';
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly nativeAnchor?: string;
}

export interface RuntimeCompactionOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly checkpoint?: RuntimeCompactionCheckpoint;
}

export interface RuntimeTokenTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
}

export interface RuntimeUsageSummary {
  readonly total: RuntimeTokenTotals | null;
  readonly byAgent?: readonly {
    readonly agentPath: readonly string[];
    readonly tokens: RuntimeTokenTotals;
  }[];
  readonly unattributed?: RuntimeTokenTotals;
}

export interface RuntimeHistoryInjectionItem {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface RuntimeHistoryInjectionResult {
  readonly supported: boolean;
  readonly injectedCount: number;
  readonly threadId?: string;
  readonly nativeSessionFile?: string | null;
  readonly reason?: string;
}

export type RuntimeSessionEvent =
  | {
      readonly seq: number;
      readonly kind: 'status';
      readonly status: 'idle' | 'running';
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'turn_started';
      readonly turnId?: string;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'text_delta';
      readonly text: string;
      readonly messageId?: string;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'reasoning_delta';
      readonly text: string;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'tool_call';
      readonly callId: string;
      readonly toolName: string;
      readonly input?: unknown;
      readonly status: 'started' | 'completed' | 'failed';
      readonly outputText?: string;
      readonly fileChanges?: readonly {
        readonly path: string;
        readonly kind: 'add' | 'modify' | 'delete';
      }[];
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'task_lifecycle';
      readonly taskId: string;
      readonly taskType?: string;
      readonly status: 'started' | 'completed' | 'failed' | 'stopped';
      readonly summary?: string;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'user_question';
      readonly requestId: string;
      readonly questions: unknown;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'compaction';
      readonly phase: 'started' | 'ended';
      readonly checkpoint?: RuntimeCompactionCheckpoint;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'usage';
      readonly usage: RuntimeUsageSummary;
      readonly contextUsage?: { readonly tokens: number; readonly contextWindow: number } | null;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'turn_ended';
      readonly outcome: 'completed' | 'aborted' | 'failed';
      readonly forkAnchor?: string;
      readonly errorMessage?: string;
      readonly failureClass?: string;
      readonly agentPath: readonly string[];
    }
  | {
      readonly seq: number;
      readonly kind: 'warning';
      readonly code: string;
      readonly message: string;
      readonly agentPath: readonly string[];
    };

export interface RuntimeQueryFold<T> {
  readonly value: T;
  readonly seq: number;
}

export interface RuntimeEffectivePermissions {
  readonly requestedMode: RuntimePermissionMode;
  readonly mechanism: 'native' | 'os-sandbox' | 'bypass' | 'inherit';
}

export interface RuntimeSessionPort {
  readonly id: string;
  readonly runtimeId: RuntimeId;
  readonly profileDir: string;
  readonly effectivePermissions?: RuntimeEffectivePermissions;
  readonly capabilities?: {
    readonly durableQueue: boolean;
    readonly attribution: 'none' | 'opaque' | 'attributed' | 'nested';
    readonly images: boolean;
    readonly nativeMemory?: 'on' | 'off';
  };

  prompt(text: string, options?: RuntimePromptOptions): Promise<RuntimeSessionControlOutcome>;
  queue(text: string, options?: RuntimePromptOptions): Promise<RuntimeSessionControlOutcome>;
  withdraw?(inputId: string): Promise<RuntimeSessionControlOutcome>;
  steer?(text: string, options?: RuntimePromptOptions): Promise<RuntimeSessionControlOutcome>;
  interrupt(): Promise<RuntimeSessionControlOutcome>;
  compact?(options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<RuntimeCompactionOutcome>;
  fork?(options?: { readonly through?: string }): Promise<RuntimeSessionControlOutcome>;
  injectHistory?(
    items: readonly RuntimeHistoryInjectionItem[]
  ): Promise<RuntimeHistoryInjectionResult>;
  askSideQuestion?(
    input: RuntimeSideQuestionInput
  ): Promise<RuntimeSideQuestionOutcome>;
  answerQuestion?(
    requestId: string,
    answers: Readonly<Record<string, string | readonly string[]>>
  ): Promise<void>;
  events(
    observer: (event: RuntimeSessionEvent) => void,
    options?: {
      readonly afterSeq?: number;
      readonly coalesceText?: boolean | { readonly maxHoldMs: number };
    }
  ): () => void;
  usage(): RuntimeQueryFold<RuntimeUsageSummary>;
  contextUsage(): RuntimeQueryFold<{
    readonly tokens: number;
    readonly contextWindow: number;
  } | null>;
  model(): RuntimeQueryFold<string | null>;
  lastCompactionCheckpoint(): RuntimeCompactionCheckpoint | null;
  nativeSessionFile(): Promise<string | null>;
  dispose(): Promise<void>;
}

export interface RuntimePort {
  listDescriptors(): readonly RuntimeDescriptor[];
  getDescriptor(runtimeId: RuntimeId): RuntimeDescriptor | undefined;
  probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult>;
  probeAll(): Promise<readonly RuntimeProbeResult[]>;
  authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus>;
  listModels(runtimeId: RuntimeId): Promise<readonly RuntimeModelEntry[]>;
  accountUsage(runtimeId: RuntimeId): Promise<RuntimeAccountUsage | null>;
  checkUpdate(runtimeId: RuntimeId): Promise<RuntimeUpdateInfo | null>;
  upgrade?(
    runtimeId: RuntimeId,
    options?: RuntimeUpgradeOptions
  ): Promise<RuntimeUpgradeResult>;
  openSession(options: RuntimeOpenSessionOptions): Promise<RuntimeSessionPort>;
  setBinaryOverride?(runtimeId: RuntimeId, binaryPath: string | null): void;
  getBinaryOverrides?(): Readonly<Record<string, string>>;
}

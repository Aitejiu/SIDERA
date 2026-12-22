export type RuntimeId =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'opencode'
  | 'pi'
  | 'dsh'
  | 'muse'
  | (string & {});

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

export type AuthMountInput =
  | { readonly mode: 'native' }
  | {
      readonly mode: 'env';
      /** Session-only credential env vars; never persisted to config files and always registered for redaction. */
      readonly credentials: Readonly<Record<string, string>>;
    };

export interface CompactionMountConfig {
  readonly autoCompactTokenLimit?: number;
  readonly autoCompactPercent?: number;
  readonly customPrompt?: string;
}

export interface InstructionMountInput {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly nativeAutoMemory?: 'inherit' | 'off';
  readonly compaction?: CompactionMountConfig;
}

export interface SkillMountEntry {
  readonly slug: string;
  readonly sourceDir: string;
}

export interface SkillMountInput {
  readonly entries: readonly SkillMountEntry[];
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

export interface McpMountInput {
  readonly servers: readonly RuntimeMcpServerConfig[];
}

export type PermissionMode = 'full-access' | 'read-only' | 'inherit';

export interface PermissionMountInput {
  readonly mode?: PermissionMode;
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface SessionMountOptions {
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
  readonly auth?: AuthMountInput;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly instructions?: InstructionMountInput;
  readonly skills?: SkillMountInput;
  readonly mcp?: McpMountInput;
  readonly permissions?: PermissionMountInput;
  readonly userQuestions?: 'host';
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly retainedBytes?: number;
  readonly endTurnProcessesOnAbort?: boolean;
  readonly ephemeral?: boolean;
  readonly maxTokens?: number;
  readonly onOpenStep?: (step: RuntimeOpenStep) => void;
}

export interface SessionInputImage {
  readonly path: string;
  readonly mediaType?: string;
}

export interface SessionInputOptions {
  readonly inputId?: string;
  readonly images?: readonly SessionInputImage[];
}

export interface SessionDeliverOptions extends SessionInputOptions {
  readonly when?: 'now' | 'next_turn' | 'interrupt';
}

export interface SessionControlOutcome {
  readonly accepted: boolean;
  readonly code?: string;
  readonly reason?: string;
}

export interface SessionDeliverOutcome extends SessionControlOutcome {
  readonly landed: 'prompted' | 'steered' | 'queued' | 'rejected';
}

export interface CompactionCheckpoint {
  readonly summaryText: string | null;
  readonly visibility: 'plaintext' | 'encrypted_or_opaque';
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly nativeAnchor?: string;
}

export interface SessionCompactionOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly checkpoint?: CompactionCheckpoint;
}

export interface HistoryInjectionItem {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface HistoryInjectionResult {
  readonly supported: boolean;
  readonly injectedCount: number;
  readonly threadId?: string;
  readonly nativeSessionFile?: string | null;
  readonly reason?: string;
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

export interface SideQuestionInput {
  readonly question: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface SideQuestionOutcome {
  readonly ok: boolean;
  readonly answer?: string;
  readonly reason?: string;
  readonly usage?: RuntimeTokenTotals;
  readonly mechanism: 'native_fork';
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
      readonly checkpoint?: CompactionCheckpoint;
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

export interface QueryFold<T> {
  readonly value: T;
  readonly seq: number;
}

export interface SessionEffectivePermissions {
  readonly requestedMode: PermissionMode;
  readonly mechanism: 'native' | 'os-sandbox' | 'bypass' | 'inherit';
}

export interface RuntimeSession {
  readonly id: string;
  readonly runtimeId: RuntimeId;
  readonly profileDir: string;
  readonly effectivePermissions: SessionEffectivePermissions;
  readonly capabilities: {
    readonly durableQueue: boolean;
    readonly attribution: 'none' | 'opaque' | 'attributed' | 'nested';
    readonly images: boolean;
    readonly nativeMemory?: 'on' | 'off';
  };

  prompt(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome>;
  queue(text: string, options?: SessionInputOptions): Promise<SessionControlOutcome>;
  deliver(text: string, options?: SessionDeliverOptions): Promise<SessionDeliverOutcome>;
  abort(): Promise<SessionControlOutcome>;
  dispose(): Promise<void>;

  readonly steer?: (text: string, options?: SessionInputOptions) => Promise<SessionControlOutcome>;
  readonly withdraw?: (inputId: string) => Promise<SessionControlOutcome>;
  readonly stopTask?: (taskId: string) => Promise<SessionControlOutcome>;
  readonly compact?: (options?: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }) => Promise<SessionCompactionOutcome>;
  readonly injectHistory?: (items: readonly HistoryInjectionItem[]) => Promise<HistoryInjectionResult>;
  readonly answerQuestion?: (
    requestId: string,
    answers: Readonly<Record<string, string | readonly string[]>>
  ) => Promise<void>;
  readonly nativeSessionFile?: () => Promise<string | null>;
  readonly resources?: () => Promise<{
    readonly rss: number;
    readonly processes: number;
    readonly scope?: 'shared_process';
  } | null>;
  readonly askSideQuestion?: (input: SideQuestionInput) => Promise<SideQuestionOutcome>;

  events(
    observer: (event: RuntimeSessionEvent) => void,
    options?: {
      readonly afterSeq?: number;
      readonly coalesceText?: boolean | { readonly maxHoldMs: number };
    }
  ): () => void;

  status(): QueryFold<'idle' | 'running'>;
  model(): QueryFold<string | null>;
  effort(): QueryFold<string | null>;
  usage(): QueryFold<RuntimeUsageSummary>;
  contextUsage(): QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null>;
}

export type ConfigFormat = 'json' | 'jsonc' | 'toml';

export interface ConfigSanitizationRule {
  readonly sourceRelPath: string;
  readonly fallbackSourceRelPaths?: readonly string[];
  readonly targetRelPath: string;
  readonly format: ConfigFormat;
  readonly optional?: boolean;
  readonly omitKeys?: readonly string[];
  readonly pickKeys?: readonly string[];
  readonly omitNestedKeys?: readonly (readonly string[])[];
  /**
   * Optional key inside a seeded config whose object map holds native
   * environment variables. Explicit session/module env overrides delete
   * matching keys from this map before the isolated config is serialized.
   */
  readonly embeddedEnvKey?: string;
}

export interface CredentialLinkSpec {
  readonly sourceRelPath: string;
  readonly targetRelPath: string;
  readonly optional?: boolean;
  readonly kind?: 'file' | 'dir';
}

export interface ResolvedInstructions {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
}

export interface AmbientSkillIsolationContext {
  readonly selectedSlugs: readonly string[];
  readonly hostHome: string;
  readonly profileDir: string;
  readonly isResume: boolean;
  readonly isFork: boolean;
}

export interface HarnessSkillDialect {
  /** Relative directory under profileDir where selected skill symlinks are mounted. */
  readonly targetRelDir: string;
  /**
   * Optional native hook invoked when `isolateAmbientSkills !== false`.
   * Implementations merge CLI-native config to block unselected host-global skills.
   */
  readonly isolateAmbient?: (
    ctx: AmbientSkillIsolationContext,
    builder: MountCanvas
  ) => void;
}

export interface HarnessInstructionsDialect {
  readonly supportsSystemPromptReplace: boolean;
  readonly supportsAppendSystemPrompt: boolean;
  readonly reSupplyAppendOnResume: boolean;
  /** Applies native auto-memory disable for this CLI (config/env/builder options). */
  readonly applyAutoMemoryOff?: (builder: MountCanvas) => void;
  /** Applies native compaction tuning for this CLI. */
  readonly applyCompaction?: (
    compaction: CompactionMountConfig,
    builder: MountCanvas
  ) => void;
}

export interface HarnessPermissionsDialect {
  readonly supportsNativeReadOnly: boolean;
  readonly supportsSandboxReadOnlyFallback: boolean;
  /** Whether the CLI accepts a tool denylist; false throws RuntimeUnsupportedOptionError early. */
  readonly supportsDisallowedTools?: boolean;
  /**
   * Applies the CLI's native read-only switch. Returns false when a conflicting
   * option (for example host user questions) forces OS-sandbox fallback instead.
   */
  readonly applyNativeReadOnly?: (ctx: MountContext, builder: MountCanvas) => boolean;
}

export interface HarnessDialect {
  readonly id: RuntimeId;
  readonly brand?: RuntimeBrandInfo;
  readonly binaryNames: readonly string[];
  readonly binaryOverrideEnv?: string;
  readonly minVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
  readonly supportsCrossCwdResume: boolean;
  readonly supportsHistoryInjection: boolean;
  /** Env var mappings relative to `profileDir`, or `null` to explicitly unset inherited env. */
  readonly profileEnv: Readonly<Record<string, string | null>>;
  /** Persistent subdirectories inside `profileDir` to ensure exist with mode `0700`. */
  readonly persistentDirs?: readonly string[];
  readonly credentialLinks?: readonly CredentialLinkSpec[];
  readonly configSanitization?: readonly ConfigSanitizationRule[];
  readonly instructions?: HarnessInstructionsDialect;
  readonly skills?: HarnessSkillDialect;
  readonly mcp?: {
    readonly requiresCredentialFreeBridge: boolean;
  };
  readonly permissions?: HarnessPermissionsDialect;
}

export interface MountCanvas {
  readonly profileDir: string;
  readonly hostHome: string;
  readonly hostEnv: NodeJS.ProcessEnv;
  resolveProfilePath(relPath: string): string;
  ensureDir(relPath: string, mode?: number): string;
  ensureSymlink(
    targetAbsPath: string,
    linkRelPath: string,
    kind?: 'file' | 'dir',
    options?: { readonly copyFileInOsSandbox?: boolean }
  ): void;
  seedSanitizedConfig(spec: ConfigSanitizationRule): boolean;
  mergeJson(relPath: string, patch: Readonly<Record<string, unknown>>): void;
  mergeToml(relPath: string, patch: Readonly<Record<string, unknown>>): void;
  mergeEnvJson(envKey: string, patch: Readonly<Record<string, unknown>>): void;
  /**
   * Records baseline host environment forwarding without marking the key as
   * an explicit session/module override.
   */
  seedHostEnv(key: string, value: string | null): void;
  setEnv(key: string, value: string | null): void;
  setRelativeProfileEnv(key: string, relPath: string): void;
  prependPath(dir: string): void;
  addLaunchArgs(...args: readonly string[]): void;
  addMcpServer(server: RuntimeMcpServerConfig): void;
  addDisallowedTool(toolName: string): void;
  addSecretForRedaction(secret: string): void;
  addDisposer(fn: () => void | Promise<void>): void;
  setEffectivePermissions(
    requestedMode: PermissionMode,
    mechanism: SessionEffectivePermissions['mechanism']
  ): void;
  setNativeMemoryDefault(value: 'off'): void;
  setResolvedInstructions(instructions: ResolvedInstructions): void;
}

export interface MountContext {
  readonly options: SessionMountOptions;
  readonly harness: HarnessDialect;
  readonly profileDir: string;
  readonly hostHome: string;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly isResume: boolean;
  readonly isFork: boolean;
}

export interface MountModule {
  readonly name: string;
  readonly order?: number;
  apply(ctx: MountContext, builder: MountCanvas): void | Promise<void>;
}

export interface RuntimeEngine {
  listDescriptors(): readonly RuntimeDescriptor[];
  getDescriptor(runtimeId: RuntimeId): RuntimeDescriptor | undefined;
  probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult>;
  probeAll(): Promise<readonly RuntimeProbeResult[]>;
  authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus>;
  listModels(runtimeId: RuntimeId): Promise<readonly RuntimeModelEntry[]>;
  accountUsage(runtimeId: RuntimeId): Promise<RuntimeAccountUsage | null>;
  checkUpdate(runtimeId: RuntimeId): Promise<RuntimeUpdateInfo | null>;
  upgrade(runtimeId: RuntimeId, options?: RuntimeUpgradeOptions): Promise<RuntimeUpgradeResult>;
  openSession(options: SessionMountOptions): Promise<RuntimeSession>;
  registerHarness(harness: HarnessDialect): void;
  registerModule(module: MountModule): void;
  setBinaryOverride(runtimeId: RuntimeId, binaryPath: string | null): void;
  getBinaryOverrides(): Readonly<Record<string, string>>;
}

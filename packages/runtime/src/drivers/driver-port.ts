import type {
  CompactionCheckpoint,
  HistoryInjectionItem,
  HistoryInjectionResult,
  QueryFold,
  RuntimeAccountUsage,
  RuntimeAuthStatus,
  RuntimeBrandInfo,
  RuntimeId,
  RuntimeMcpServerConfig,
  RuntimeModelEntry,
  RuntimePlatform,
  RuntimeProbeResult,
  RuntimeSessionEvent,
  RuntimeTokenTotals,
  RuntimeUpdateInfo,
  RuntimeUpgradeOptions,
  RuntimeUpgradeResult,
  RuntimeUsageSummary,
  ResolvedInstructions,
  SideQuestionInput,
  SideQuestionOutcome,
  SessionCompactionOutcome,
  SessionControlOutcome,
  SessionDeliverOptions,
  SessionDeliverOutcome,
  SessionEffectivePermissions,
  SessionInputOptions,
  SessionMountOptions
} from '../contracts/index.js';

export interface DriverMetadata {
  readonly id: RuntimeId;
  readonly brand?: RuntimeBrandInfo;
  readonly minVersion?: string;
  readonly suggestedMinVersion?: string;
  readonly verifiedPlatforms?: readonly RuntimePlatform[];
}

export interface DriverProbeOptions {
  readonly env?: Readonly<Record<string, string | null>>;
}

export interface DriverQueryOptions {
  readonly env?: Readonly<Record<string, string | null>>;
  readonly cwd?: string;
  readonly timeoutMs?: number;
}

export interface DriverOpenSessionInput {
  readonly options: SessionMountOptions;
  readonly profileDir: string;
  readonly env: Readonly<Record<string, string | null>>;
  readonly launchArgs: readonly string[];
  readonly mcpServers: readonly RuntimeMcpServerConfig[];
  readonly disallowedTools: readonly string[];
  readonly effectivePermissions: SessionEffectivePermissions;
  readonly nativeMemoryDefault?: 'off';
  readonly resolvedInstructions: ResolvedInstructions;
  readonly redact: (text: string) => string;
}

export interface DriverEventsOptions {
  readonly afterSeq?: number;
}

export interface DriverSession {
  readonly id: string;
  readonly runtimeId: RuntimeId;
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

  events(observer: (event: RuntimeSessionEvent) => void, options?: DriverEventsOptions): () => void;

  status(): QueryFold<'idle' | 'running'>;
  model(): QueryFold<string | null>;
  effort(): QueryFold<string | null>;
  usage(): QueryFold<RuntimeUsageSummary>;
  contextUsage(): QueryFold<{ readonly tokens: number; readonly contextWindow: number } | null>;
}

export interface RuntimeDriverPort {
  getMetadata(runtimeId: RuntimeId): DriverMetadata | undefined;
  probe(runtimeId: RuntimeId, options?: DriverProbeOptions): Promise<RuntimeProbeResult>;
  authStatus(runtimeId: RuntimeId, options?: DriverQueryOptions): Promise<RuntimeAuthStatus>;
  listModels(runtimeId: RuntimeId, options?: DriverQueryOptions): Promise<readonly RuntimeModelEntry[]>;
  accountUsage(runtimeId: RuntimeId, options?: DriverQueryOptions): Promise<RuntimeAccountUsage | null>;
  checkUpdate(runtimeId: RuntimeId, options?: DriverQueryOptions): Promise<RuntimeUpdateInfo | null>;
  upgrade?(
    runtimeId: RuntimeId,
    options?: DriverQueryOptions & RuntimeUpgradeOptions
  ): Promise<RuntimeUpgradeResult | null>;
  openSession(input: DriverOpenSessionInput): Promise<DriverSession>;
}

export type { CompactionCheckpoint, RuntimeTokenTotals };

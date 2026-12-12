/**
 * Public Runtime contracts, contract version `sidera.v1`.
 *
 * These types are the serializable boundary between a host (the SIDERA
 * server, chat, or a future headless consumer) and the Runtime module. Native
 * ids stay opaque strings; product ids are UUID strings.
 *
 * Semantic mapping to the SIDERA agent contracts is documented in
 * packages/runtime/ARCHITECTURE.md.
 */
export const SIDERA_CONTRACT_VERSION = 'sidera.v1';
export type SideraContractVersion = typeof SIDERA_CONTRACT_VERSION;

/**
 * Contract version persisted by builds from before the 2026-12-07 SIDERA
 * rename. It is accepted when reading existing rows but never written.
 */
export const LEGACY_CONTRACT_VERSION = 'workbench.v1';
export type ReadableContractVersion = SideraContractVersion | typeof LEGACY_CONTRACT_VERSION;

export function isReadableContractVersion(value: unknown): value is ReadableContractVersion {
  return value === SIDERA_CONTRACT_VERSION || value === LEGACY_CONTRACT_VERSION;
}

/** Stable product identifier. The product generates and owns these UUIDs. */
export type Uuid = string;
/** ISO-8601 timestamp with timezone. */
export type IsoDateTime = string;

export type SupportStatus = 'supported' | 'unsupported' | 'unconfirmed';

export interface CapabilitySupport {
  readonly status: SupportStatus;
  readonly reasonCode: string;
  readonly constraints: Readonly<Record<string, unknown>>;
}

export interface RuntimeBrandInfo {
  /** Runtime kind key when this object comes from the offline brand dictionary. */
  readonly kind?: string;
  readonly name: string;
  readonly icon: string | null;
  readonly icons?: {
    readonly light: string;
    readonly dark: string;
  };
  /** Resolved light/dark data URIs in the offline brand dictionary. */
  readonly light?: string;
  readonly dark?: string;
}

export interface RuntimeDescriptor {
  readonly runtimeId: Uuid;
  readonly kind: string;
  readonly displayName: string;
  readonly executablePath?: string;
  readonly version?: string;
  readonly brand?: RuntimeBrandInfo;
  readonly suggestedMinVersion?: string;
  readonly capabilities: Readonly<Record<string, CapabilitySupport>>;
}

/** Explicit provider/model/variant. No implicit fallback is represented. */
export interface ModelSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
}

/** Explicit reasoning/thinking variant; native mapping happens in the adapter. */
export interface ThinkingSelection {
  readonly variant?: string;
}

/** Opaque native session reference; never parsed or synthesized by callers. */
export interface NativeSessionRef {
  readonly runtimeId: Uuid;
  readonly sessionId: string;
}

/** Additive proof returned after an owned move reached its authorized target. */
export interface NativeSessionMoveResult extends NativeSessionRef {
  readonly directory: string;
}

export interface RuntimeSessionMoveVerificationRequest {
  readonly reference: NativeSessionRef;
  /** Chat-owned opaque attempt identity, not authority by itself. */
  readonly attemptId: string;
  readonly fromDirectory: string;
  readonly targetDirectory: string;
}

export type RuntimeSessionMoveSubmission =
  | {
      readonly status: 'confirmed';
      readonly runtimeId: Uuid;
      readonly sessionId: string;
      readonly directory: string;
    }
  | {
      readonly status: 'refused';
      readonly reasonCode: string;
    }
  | {
      readonly status: 'unresolved';
      readonly reasonCode: string;
    };

export type RuntimeSessionMoveVerification =
  | {
      readonly status: 'confirmed';
      readonly runtimeId: Uuid;
      readonly sessionId: string;
      readonly directory: string;
    }
  | {
      readonly status: 'rejected';
      readonly reasonCode: string;
    }
  | {
      readonly status: 'unresolved';
      readonly reasonCode: string;
    };

export interface SkillPin {
  readonly name: string;
  /** Stable resource identity for new trusted pins. */
  readonly resourceId?: Uuid;
  readonly revision?: number;
  readonly digest?: string;
  /** Legacy display/path hint; never a trusted identity. */
  readonly path?: string;
  /** Legacy digest field retained for existing consumers. */
  readonly packageHash?: string;
}

export interface McpPin {
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  /** Legacy digest field retained for existing consumers. */
  readonly configurationHash?: string;
  readonly resourceId?: Uuid;
  readonly revision?: number;
  readonly digest?: string;
  readonly credentialIds?: readonly Uuid[];
  readonly enabled?: boolean;
}

/**
 * Settings resolved once by the catalog immediately before an execution starts.
 * A running execution keeps this snapshot even when role/revision changes.
 */
export type RuntimeAuthSource = 'native_current' | 'workbench_credential';
export type ExecutionPermissionProfile = 'standard' | 'builder_readonly';
export type ExecutionPermissionMode =
  | 'full-access'
  | 'auto'
  | 'accept-edits'
  | 'plan'
  | 'inherit';

export const EXECUTION_PERMISSION_MODES: readonly ExecutionPermissionMode[] = [
  'full-access',
  'auto',
  'accept-edits',
  'plan',
  'inherit'
];

export function isExecutionPermissionMode(value: unknown): value is ExecutionPermissionMode {
  return (
    typeof value === 'string' &&
    (EXECUTION_PERMISSION_MODES as readonly string[]).includes(value)
  );
}

export interface ResolvedExecutionSettings {
  readonly roleRevision: number;
  /** Explicit execution permission profile; omitted equates to 'standard'. */
  readonly permissionProfile?: ExecutionPermissionProfile;
  /** Explicit execution permission mode; omitted equates to 'full-access'. */
  readonly permissionMode?: ExecutionPermissionMode;
  /** New explicit discriminator; omitted keeps legacy credentialIds semantics. */
  readonly authSource?: RuntimeAuthSource;
  readonly runtimeConfigRevision?: number;
  /** Stable opaque configuration scope; W04 uses it to keep role resources apart. */
  readonly scopeId?: Uuid;
  /** Absent means the configuration is not runnable yet. */
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly instructions: readonly string[];
  readonly skills: readonly SkillPin[];
  readonly mcp: readonly McpPin[];
  /** Credential refs the executor may read through an injected SecretReader. */
  readonly credentialIds?: readonly Uuid[];
}

export interface RuntimeInputImage {
  readonly mimeType: 'image/png';
  readonly data: Uint8Array;
}

/** One completed earlier turn of the same chat, used only for read-only handoff tools. */
export interface RuntimeHandoffTurn {
  /** 1-based, ascending by conversation order. */
  readonly turnNumber: number;
  readonly inputId: Uuid;
  readonly userText: string;
  readonly assistantText: string;
  readonly fileChangesSummary?: string;
  readonly createdAt: string;
}

export interface RuntimeExecutionRequest {
  /** Caller-stable idempotency key for this execution attempt. */
  readonly operationId: Uuid;
  readonly runtimeId: Uuid;
  readonly workspaceDirectory: string;
  readonly input: {
    readonly text: string;
    /** Host-delivered immutable images; empty text is valid with at least one. */
    readonly images?: readonly RuntimeInputImage[];
    /** Optional OAR delivery mode when dispatching into a session (`prompt` by default). */
    readonly delivery?: 'prompt' | 'steer' | 'queue';
  };
  readonly settings: ResolvedExecutionSettings;
  /** Resume this native session when present; the adapter must not invent one. */
  readonly nativeSessionRef?: NativeSessionRef;
  /**
   * Completed chat turns available to a read-only on-demand history tool when
   * this start creates a new native session. Never appended to system prompts.
   */
  readonly handoffHistory?: readonly RuntimeHandoffTurn[];
  /**
   * Optional caller-context environment variables injected on standard coding
   * turns (never on `builder_readonly` or verification-only sessions).
   */
  readonly sessionEnvironment?: Readonly<Record<string, string>>;
  /**
   * Optional absolute PATH entries prepended for standard coding turns. Empty
   * strings and relative paths are dropped before launching OAR sessions.
   */
  readonly prependPath?: readonly string[];
}

export type OperationStatus = 'accepted' | 'busy' | 'rejected' | 'unknown';

export interface ExecutionStartReceipt {
  readonly contractVersion: SideraContractVersion;
  readonly operationId: Uuid;
  readonly status: OperationStatus;
  readonly executionId?: Uuid;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly reasonCode?: string;
}

export type ExecutionState =
  | 'preparing'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'interrupted'
  | 'unknown';

export interface ExecutionSnapshot {
  readonly contractVersion: SideraContractVersion;
  readonly executionId: Uuid;
  readonly runtimeId: Uuid;
  readonly state: ExecutionState;
  /** The model explicitly requested for this execution. */
  readonly requestedModel: ModelSelection;
  readonly authSource?: RuntimeAuthSource;
  /** Filled only from a real assistant/model observation; never copied from the request. */
  readonly reportedModel?: ModelSelection;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly lastEventSequence: number;
  readonly reasonCode?: string;
}

export type ExecutionTurnSnapshotStatus = 'ready' | 'pending' | 'unavailable' | 'unsupported';

export type ExecutionTurnSnapshotReason =
  | 'turn_in_progress'
  | 'execution_state_unverified'
  | 'native_input_missing'
  | 'preparation_missing'
  | 'session_missing'
  | 'session_busy'
  | 'directory_changed'
  | 'process_not_available'
  | 'native_adapter_unsupported'
  | 'native_version_unsupported'
  | 'native_unavailable'
  | 'native_identity_unverified'
  | 'native_idle_unverified'
  | 'native_response_invalid'
  | 'native_response_too_large'
  | 'request_not_authorized'
  | 'runtime_closed';

export type ExecutionTurnSnapshotFileStatus = 'added' | 'deleted' | 'modified';

export interface ExecutionTurnSnapshotFile {
  /** Safe relative path only; never an absolute or traversal path. */
  readonly file: string;
  readonly status: ExecutionTurnSnapshotFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly patchStatus: 'available' | 'truncated' | 'omitted';
  readonly patch?: string;
  /** Native FileDiff.Info.more; true means the source marked more content. */
  readonly more: boolean;
}

export type ExecutionTurnSnapshot =
  | {
      readonly executionId: Uuid;
      readonly source: 'native-turn-snapshot';
      readonly status: 'ready';
      readonly observedAt: IsoDateTime;
      readonly files: readonly ExecutionTurnSnapshotFile[];
      readonly more: boolean;
      readonly truncated: boolean;
    }
  | {
      readonly executionId: Uuid;
      readonly source: 'native-turn-snapshot';
      readonly status: 'pending' | 'unavailable' | 'unsupported';
      readonly reasonCode: ExecutionTurnSnapshotReason;
    };

export interface ExecutionTurnChangesSummaryFile {
  readonly file: string;
  readonly status: ExecutionTurnSnapshotFileStatus;
  readonly additions: number;
  readonly deletions: number;
}

export interface ExecutionTurnChangesSummary {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly more: boolean;
  readonly truncated: boolean;
  readonly files: readonly ExecutionTurnChangesSummaryFile[];
}

export interface RuntimeCompactionRequest {
  readonly runtimeId: Uuid;
  readonly workspaceDirectory: string;
  readonly nativeSessionRef: NativeSessionRef;
  readonly settings: ResolvedExecutionSettings;
  readonly operationId: Uuid;
}

export interface RuntimeCompactionReceipt {
  readonly contractVersion: SideraContractVersion;
  readonly operationId: Uuid;
  readonly status: 'completed' | 'unconfirmed';
  readonly reasonCode?: string;
  readonly message?: string;
  readonly nativeSessionRef: NativeSessionRef;
  readonly contextUsage?: {
    readonly contextTokens?: number;
    readonly contextWindow?: number;
  };
}

export type ExecutionEventKind =
  | 'status'
  | 'reply.delta'
  | 'reasoning.delta'
  | 'tool.start'
  | 'tool.update'
  | 'tool.result'
  | 'approval'
  | 'usage'
  | 'terminal'
  | 'unknown';

export interface ExecutionEvent {
  readonly contractVersion: SideraContractVersion;
  readonly executionId: Uuid;
  /** Positive, gap-free per execution. */
  readonly sequence: number;
  readonly kind: ExecutionEventKind;
  readonly occurredAt: IsoDateTime;
  readonly operationId?: Uuid;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ExecutionEventPage {
  readonly events: readonly ExecutionEvent[];
  readonly nextSequence: number;
  readonly hasMore: boolean;
}

export type StopStatus = 'accepted' | 'stopped' | 'failed' | 'unknown';

export interface StopReceipt {
  readonly operationId: Uuid;
  readonly status: StopStatus;
  readonly reasonCode?: string;
}

export interface ApprovalReply {
  /** Caller-stable idempotency key for this reply attempt. */
  readonly operationId: Uuid;
  readonly requestId: string;
  readonly decision: 'once' | 'always' | 'reject';
  readonly message?: string;
}

export interface RuntimeCapabilityReport {
  readonly runtimeId: Uuid;
  readonly observedAt: IsoDateTime;
  readonly capabilities: Readonly<Record<string, CapabilitySupport>>;
}

export interface RuntimeInstallation {
  readonly runtimeId: Uuid;
  readonly kind: string;
  readonly executablePath: string;
  readonly version: string;
  readonly brand?: RuntimeBrandInfo;
  readonly suggestedMinVersion?: string;
  readonly capabilities: Readonly<Record<string, CapabilitySupport>>;
  readonly registeredAt: IsoDateTime;
}

export interface RegisterInstallationRequest {
  readonly executablePath: string;
  /** Runtime kind supported by the OAR executable catalog (default 'opencode'). */
  readonly kind?: string;
}

export type RuntimeDiscoverySource =
  | 'path'
  | 'known_location'
  | 'mac_app_bundle'
  | 'login_shell';

export type RuntimeDiscoveryAdapterStatus = 'available' | 'not_implemented';

export interface RuntimeDiscoveryAdapter {
  /** Adapter availability is independent from whether this path is registered. */
  readonly status: RuntimeDiscoveryAdapterStatus;
  readonly reasonCode: string;
}

export interface RuntimeDiscoveryCandidate {
  readonly kind: string;
  /** Canonical absolute executable path after realpath; never a runtimeId. */
  readonly executablePath: string;
  /** The path as observed before canonicalization. */
  readonly observedPath: string;
  readonly source: RuntimeDiscoverySource;
  /** Only a version actually verified by this operation; discovery does not run every binary. */
  readonly version: string | null;
  readonly adapter: RuntimeDiscoveryAdapter;
  /** Static non-secret brand metadata from the runtime catalog (zero execution). */
  readonly brand?: RuntimeBrandInfo;
  /** Static non-secret suggested minimum version from the runtime catalog (zero execution). */
  readonly suggestedMinVersion?: string;
  /** Set only when exactly one registered installation has this canonical path. */
  readonly linkedRuntimeId?: Uuid;
}

export interface RuntimeDiscoveryResult {
  readonly observedAt: IsoDateTime;
  readonly status: 'complete' | 'partial' | 'error';
  readonly reasonCode?: string;
  readonly candidates: readonly RuntimeDiscoveryCandidate[];
}

export interface RuntimeDiscoveryService {
  discover(): Promise<RuntimeDiscoveryResult>;
}

export type RuntimeNativeAuthStatus =
  | 'present'
  | 'absent'
  | 'ambiguous'
  | 'invalid'
  | 'unknown'
  | 'unsupported';

export interface RuntimeNativeAuthState {
  readonly providerId: string;
  readonly status: RuntimeNativeAuthStatus;
  readonly reasonCode?: string;
  /** Count only; no credential ids, values, labels or full DTOs. */
  readonly connectionCount?: number;
  /** Non-secret environment variable name declared by a custom provider. */
  readonly requiredEnvKey?: string;
}

export interface RuntimeNativeModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly displayName?: string;
  /** Native per-model default effort, when the selected installation reports it. */
  readonly defaultEffort?: string;
  /** Native per-model supported effort tokens; omitted when not applicable. */
  readonly efforts?: readonly string[];
  /** Native input modalities, when the selected installation reports them. */
  readonly input?: readonly string[];
  /** `live` is current metadata; `bundled` is the installation's offline snapshot. */
  readonly catalogSource?: 'live' | 'bundled' | 'unconfirmed';
  readonly isDefault?: boolean;
}

export interface RuntimeLoginGuidance {
  readonly executablePath: string;
  readonly argv: readonly string[];
  /** Fixed, shell-quoted guidance for display; never executed by this call. */
  readonly display: string;
  /** Non-command guidance that must be shown separately from the command. */
  readonly hint?: string;
}

export interface RuntimeNativeStoreState {
  readonly status: 'ready' | 'missing' | 'unreadable' | 'unknown';
  readonly reasonCode?: string;
}

export interface RuntimeAccountUsageWindow {
  readonly id?: string;
  readonly label: string;
  readonly usedRatio: number;
  readonly usedPercent: number;
  readonly resetsAt?: IsoDateTime;
  readonly durationMs?: number;
  readonly scope?:
    | { readonly kind: 'account' }
    | { readonly kind: 'model'; readonly name: string }
    | { readonly kind: 'models'; readonly name: string };
}

export interface RuntimeAccountUsageSummary {
  readonly status: 'available' | 'reauth_required' | 'unavailable' | 'unsupported';
  readonly reasonCode?: string;
  readonly plan?: string;
  readonly rateLimited?: boolean;
  readonly windows: readonly RuntimeAccountUsageWindow[];
  readonly credits?: {
    readonly available: boolean;
    readonly unlimited?: boolean;
    readonly balance?: string;
  };
}

export interface RuntimeNativeStatus {
  readonly runtimeId: Uuid;
  readonly executablePath: string;
  readonly executableVersion: string;
  readonly checkedAt: IsoDateTime;
  readonly brand?: RuntimeBrandInfo;
  readonly nativeStore?: RuntimeNativeStoreState;
  readonly models: readonly RuntimeNativeModel[];
  readonly auth?: RuntimeNativeAuthState;
  readonly accountUsage?: RuntimeAccountUsageSummary;
  readonly login?: RuntimeLoginGuidance;
  /** Host-level availability; set by the product route, not by an adapter. */
  readonly loginAction?: {
    readonly available: boolean;
    readonly label?: string;
    readonly reasonCode?: string;
  };
}

export interface RuntimeNativeStatusRequest {
  readonly runtimeId: Uuid;
  readonly providerId?: string;
  readonly refresh?: boolean;
}

export interface RuntimeNativeStatusService {
  inspect(request: RuntimeNativeStatusRequest): Promise<RuntimeNativeStatus>;
  /**
   * Internal host plan for the official interactive login. The plan is never
   * returned by the public status DTO; a host may spawn it only after an
   * explicit user action for this exact installation/provider.
   */
  planLogin?(request: RuntimeNativeStatusRequest): Promise<RuntimeNativeLoginPlan>;
}

export interface RuntimeNativeLoginPlan {
  readonly runtimeId: Uuid;
  readonly providerId?: string;
  readonly executablePath: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** Shell-quoted command for a different terminal; never executed as text. */
  readonly display: string;
  readonly hint?: string;
}

export interface RuntimeModelInspectionRequest {
  readonly runtimeId: Uuid;
  /** Explicit absolute location whose isolated metadata context is inspected. */
  readonly workspaceDirectory: string;
  /** Authorized settings scope; not a chat/Task id and not persisted by inspection. */
  readonly scopeId: Uuid;
  /** Optional provider filter; generated owned aliases are never accepted as canonical input. */
  readonly providerId?: string;
  /** Optional credential ref; requires providerId. Only this ref may be read. */
  readonly credentialId?: Uuid;
  /** Optional model filter; requires providerId. */
  readonly modelId?: string;
  /** Optional variant filter; requires modelId. */
  readonly variant?: string;
}

export interface RuntimeProviderSummary {
  readonly providerId: string;
  readonly canonicalProviderId?: string;
  readonly name: string;
  readonly activation: string;
}

export interface RuntimeModelSummary {
  readonly providerId: string;
  readonly modelId: string;
  readonly name: string;
  readonly variants: readonly string[];
  readonly enabled: boolean;
  readonly nativeStatus: string;
  /** Authoritative input modalities when reported by the runtime; omitted when unknown. */
  readonly input?: readonly ('text' | 'image')[];
}

export interface RuntimeModelSelection {
  readonly requestedModel: ModelSelection;
  readonly status: 'matched' | 'mismatch' | 'unverified';
  readonly reasonCode?: string;
}

export interface RuntimeModelInspection {
  readonly contractVersion: SideraContractVersion;
  readonly runtimeId: Uuid;
  readonly checkedAt: IsoDateTime;
  readonly status: 'observed' | 'unconfirmed' | 'unsupported';
  readonly providers: readonly RuntimeProviderSummary[];
  readonly models: readonly RuntimeModelSummary[];
  readonly selection?: RuntimeModelSelection;
}

export interface RuntimeModelInspectionService {
  inspect(request: RuntimeModelInspectionRequest): Promise<RuntimeModelInspection>;
}

export interface RuntimeSyncWarning {
  readonly kind: string;
  readonly executablePath: string;
  readonly reasonCode: string;
  readonly message: string;
}

export interface RuntimeSyncOptions {
  /** Bounded probe concurrency (default 4). */
  readonly concurrency?: number;
}

export interface RuntimeSyncResult {
  readonly installations: readonly RuntimeInstallation[];
  readonly discoveryStatus: RuntimeDiscoveryResult['status'];
  readonly warnings: readonly RuntimeSyncWarning[];
  readonly syncedAt: IsoDateTime;
}

export interface RuntimeInstallationRegistry {
  list(): Promise<readonly RuntimeInstallation[]>;
  register(request: RegisterInstallationRequest): Promise<RuntimeInstallation>;
  describe(runtimeId: Uuid): Promise<RuntimeInstallation>;
  syncDiscovered(options?: RuntimeSyncOptions): Promise<RuntimeSyncResult>;
  getPreferences(): Promise<Readonly<Record<string, Uuid>>>;
  setPreferred(kind: string, runtimeId: Uuid): Promise<void>;
}

export interface RuntimeSecretReadContext {
  readonly actor: 'local-owner';
  readonly purpose: 'model-provider' | 'credential-check' | 'mcp';
  readonly scopeId: Uuid;
  readonly roleRevision?: number;
  readonly resourceRef?: { readonly resourceId: Uuid; readonly revision: number };
}

export interface RuntimeSecretReadResult {
  readonly credentialId: Uuid;
  readonly version: number;
  /** Internal only: never included in a public DTO, event or log. */
  readonly value: string;
}

/** Injected by the composition; runtime never imports the catalog package. */
export interface RuntimeSecretReader {
  read(context: RuntimeSecretReadContext, credentialId: Uuid): Promise<RuntimeSecretReadResult>;
}

export interface RuntimeResourceReadContext {
  readonly actor: 'local-owner';
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly roleRevision: number;
}

export interface RuntimeResourceSelection {
  readonly skills: readonly SkillPin[];
  readonly mcp: readonly McpPin[];
}

export interface RuntimeResourceSelectionResult {
  readonly skills: readonly {
    readonly pin: SkillPin;
    readonly package: import('./resource-content.js').SkillPackageRead;
  }[];
  readonly mcp: readonly {
    readonly pin: McpPin;
    readonly definition: import('./resource-content.js').McpDefinitionRead;
  }[];
}

/** Host-injected versioned resource reader; Runtime never imports Catalog. */
export interface RuntimeResourceReader {
  read(
    context: RuntimeResourceReadContext,
    selection: RuntimeResourceSelection
  ): Promise<RuntimeResourceSelectionResult>;
}

export type RuntimeAuthorizedAction =
  | 'register_installation'
  | 'prepare'
  | 'session.create'
  | 'session.get'
  | 'session.move'
  | 'execution.start'
  | 'execution.get'
  | 'execution.events'
  | 'execution.interrupt'
  | 'execution.approval'
  | 'execution.reconcile'
  | 'execution.move'
  | 'execution.recover'
  | 'execution.turn-snapshot'
  | 'execution.compact'
  | 'session.permissions.get'
  | 'session.permissions.update'
  | 'model.inspect'
  | 'native.status'
  | 'native.login'
  | 'runtime.usage'
  | 'preparation.resources.get'
  | 'interactive_terminal.create'
  | 'interactive_terminal.observe'
  | 'interactive_terminal.control'
  | 'interactive_terminal.write'
  | 'interactive_terminal.close';

export interface RuntimeAuthorizeContext {
  readonly actor: 'local-owner';
  readonly scopeId: Uuid;
  readonly runtimeId?: Uuid;
  readonly terminalId?: Uuid;
  readonly workspaceDirectory?: string;
  /** Present when reconciling an incomplete move: the recorded source and target. */
  readonly targetDirectory?: string;
  readonly preparationId?: Uuid;
  readonly roleRevision?: number;
  /** Exact captured resource references for prepare/get-resources authorization. */
  readonly resourceRefs?: readonly {
    readonly resourceId: Uuid;
    readonly revision: number;
    readonly digest: string;
    readonly kind: 'skill' | 'mcp';
  }[];
  readonly nativeSessionId?: string;
  readonly nativeSessionRef?: NativeSessionRef;
  readonly operationId?: Uuid;
  readonly executionId?: Uuid;
  readonly expectedRevision?: string;
  readonly permissionRules?: readonly RuntimePermissionRule[] | null;
  readonly credentialId?: Uuid;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly variant?: string;
}

export interface RuntimeAuthorizer {
  authorize(action: RuntimeAuthorizedAction, context: RuntimeAuthorizeContext): void;
}

export type RuntimePermissionEffect = 'allow' | 'deny' | 'ask';

/** Ordered Native Session permission rule. Order is semantic. */
export interface RuntimePermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: RuntimePermissionEffect;
}

/** Null means no Session-level override; [] is an explicit empty ruleset. */
export interface RuntimeSessionPermissionPolicy {
  readonly contractVersion: SideraContractVersion;
  readonly nativeSessionRef: NativeSessionRef;
  readonly rules: readonly RuntimePermissionRule[] | null;
  /** Opaque content fingerprint of the Session identity and ordered rules. */
  readonly revision: string;
  readonly observedAt: IsoDateTime;
}

export type ExecutionRecoveryIntent = 'cancel';

export interface ExecutionRecoveryRequest {
  readonly operationId: Uuid;
  readonly intent: ExecutionRecoveryIntent;
}

export interface ExecutionRecoveryReceipt {
  readonly contractVersion: SideraContractVersion;
  readonly operationId: Uuid;
  readonly executionId: Uuid;
  readonly status: 'resolved' | 'busy' | 'rejected' | 'unknown';
  readonly snapshot?: import('./contracts.js').ExecutionSnapshot;
  readonly reasonCode?: string;
}

export interface RuntimeSessionPermissionUpdate {
  readonly operationId: Uuid;
  readonly expectedRevision: string;
  readonly rules: readonly RuntimePermissionRule[] | null;
}

export interface RuntimeSessionPermissionReceipt {
  readonly contractVersion: SideraContractVersion;
  readonly operationId: Uuid;
  readonly nativeSessionRef: NativeSessionRef;
  readonly status: 'applied' | 'busy' | 'rejected' | 'unknown';
  readonly policy?: RuntimeSessionPermissionPolicy;
  readonly reasonCode?: string;
}

export interface RuntimePreparationRequest {
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly workspaceDirectory: string;
  readonly settings: ResolvedExecutionSettings;
  readonly title?: string;
}

export interface RuntimePreparation {
  readonly preparationId: Uuid;
  readonly authSource: RuntimeAuthSource;
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly snapshotHash: string;
  readonly model: ModelSelection;
  readonly agentId: string;
  readonly workspaceDirectory: string;
  readonly status: 'ready';
  /** Non-secret summary; omitted for a legacy empty-resource preparation. */
  readonly resources?: readonly RuntimePreparationResource[];
}

export interface RuntimePreparationResource {
  readonly resourceId: Uuid;
  readonly revision: number;
  readonly kind: 'skill' | 'mcp';
  readonly name: string;
  readonly nativeName: string;
  readonly sourceDigest: string;
  readonly deliveryDigest?: string;
  readonly transport?: 'stdio' | 'http';
  readonly enabled?: boolean;
  readonly status: string;
  /** True only when the Native inventory actually reported this resource. */
  readonly observed: boolean;
  readonly verified: boolean;
  readonly observedAt?: IsoDateTime;
  readonly reasonCode?: string;
}

export interface RuntimePreparationResources {
  readonly preparationId: Uuid;
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly snapshotHash: string;
  readonly status: 'ready' | 'unverified' | 'unavailable';
  readonly verified: boolean;
  /** Timestamp when this inspection response was computed (`R2-11`). */
  readonly inspectedAt?: IsoDateTime;
  /** Latest timestamp of a live runtime resource observation; omitted when unobserved (`R2-11`). */
  readonly observedAt?: IsoDateTime;
  readonly resources: readonly RuntimePreparationResource[];
}

/** Non-secret persisted delivery facts; live connection state is never stored. */
export interface RuntimePreparationResourceSnapshot {
  readonly schema: 'sidera.runtime-preparation-resources-v1';
  readonly deliveryVersion: string;
  readonly workspaceDirectory?: string;
  readonly authSource?: RuntimeAuthSource;
  readonly permissionProfile?: ExecutionPermissionProfile;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly instructions?: readonly string[];
  readonly modelCredential?: {
    readonly credentialId: Uuid;
    readonly version: number;
  };
  readonly mcpCredentials: readonly {
    readonly resourceId: Uuid;
    readonly revision: number;
    readonly credentialId: Uuid;
    readonly version: number;
    readonly field: string;
  }[];
  readonly resources: readonly {
    readonly resourceId: Uuid;
    readonly revision: number;
    readonly kind: 'skill' | 'mcp';
    readonly name: string;
    readonly nativeName: string;
    readonly sourceDigest: string;
    readonly deliveryDigest?: string;
    readonly transport?: 'stdio' | 'http';
    readonly enabled?: boolean;
  }[];
}

export interface RuntimeNativeSession {
  readonly nativeSessionId: string;
  readonly authSource: RuntimeAuthSource;
  readonly runtimeId: Uuid;
  readonly scopeId: Uuid;
  readonly snapshotHash: string;
  readonly directory: string;
  readonly model: ModelSelection;
  readonly agentId: string;
  readonly title: string;
  readonly createdAt: IsoDateTime;
  /** `unverified` keeps the original native id so the caller can reconcile it. */
  readonly status: 'ready' | 'unverified';
}

export interface CreateSessionInput {
  readonly preparationId: Uuid;
  readonly title?: string;
  /** Optional read-only earlier-turn snapshot for an on-demand history tool. */
  readonly handoffHistory?: readonly RuntimeHandoffTurn[];
  /** Optional caller-context environment variables for standard coding turns. */
  readonly sessionEnvironment?: Readonly<Record<string, string>>;
  /** Optional absolute PATH entries prepended for standard coding turns. */
  readonly prependPath?: readonly string[];
}

export interface RuntimeNativeSessionService {
  prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation>;
  createSession(input: CreateSessionInput): Promise<RuntimeNativeSession>;
  /** Reads the original owned native id; may promote an unverified row to ready. */
  getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession>;
  /** Explicit alias for reconciling an unverified owned native id. */
  reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession>;
  moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession>;
  moveSessionForAttempt?(
    nativeSessionId: string,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission>;
  verifyMove?(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification>;
  getPermissions(reference: string | NativeSessionRef): Promise<RuntimeSessionPermissionPolicy>;
  updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt>;
  getPreparationResources(preparationId: Uuid): Promise<RuntimePreparationResources>;
  dispose(): Promise<void>;
}

export type InteractiveTerminalState = 'live' | 'finished' | 'closed';

export type InteractiveTerminalNativeStatus =
  | 'idle'
  | 'working'
  | 'done'
  | 'blocked'
  | 'error';

export interface InteractiveTerminalIdentity {
  readonly coreId: string;
  readonly address: string;
  readonly pid: number;
  readonly createdMs: number;
}

export interface InteractiveTerminalControlLease {
  readonly leaseId: Uuid;
  readonly viewerId: string;
  readonly leaseVersion: number;
  readonly acquiredAt: IsoDateTime;
}

export interface InteractiveTerminalSnapshot {
  readonly terminalId: Uuid;
  readonly runtimeId: Uuid;
  readonly runtimeKind: 'codex';
  readonly workspaceDirectory: string;
  readonly generation: number;
  readonly identity: InteractiveTerminalIdentity;
  readonly state: InteractiveTerminalState;
  readonly cols: number;
  readonly rows: number;
  readonly nativeStatus?: InteractiveTerminalNativeStatus | null;
  readonly turn: number;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitReason: string | null;
  readonly control: InteractiveTerminalControlLease | null;
  readonly createdAt: IsoDateTime;
  readonly closedAt: IsoDateTime | null;
}

export interface InteractiveTerminalScreenSnapshot {
  readonly terminalId: Uuid;
  readonly generation: number;
  readonly cols: number;
  readonly rows: number;
  readonly text: string;
  readonly complete: boolean;
  readonly how: string;
  readonly why?: string | null;
  readonly capturedAt: IsoDateTime;
}

export type InteractiveTerminalEvent =
  | {
      readonly type: 'snapshot';
      readonly sequence: number;
      readonly terminalId: Uuid;
      readonly generation: number;
      readonly occurredAt: IsoDateTime;
      readonly snapshot: InteractiveTerminalSnapshot;
      readonly screen: InteractiveTerminalScreenSnapshot;
    }
  | {
      readonly type: 'output';
      readonly sequence: number;
      readonly terminalId: Uuid;
      readonly generation: number;
      readonly occurredAt: IsoDateTime;
      readonly data: string;
      readonly encoding: 'utf8';
    }
  | {
      readonly type: 'state';
      readonly sequence: number;
      readonly terminalId: Uuid;
      readonly generation: number;
      readonly occurredAt: IsoDateTime;
      readonly snapshot: InteractiveTerminalSnapshot;
    }
  | {
      readonly type: 'lease';
      readonly sequence: number;
      readonly terminalId: Uuid;
      readonly generation: number;
      readonly occurredAt: IsoDateTime;
      readonly control: InteractiveTerminalControlLease | null;
      readonly leaseVersion: number;
    };

export interface InteractiveTerminalCreateRequest {
  readonly runtimeId: Uuid;
  readonly directory: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly operationId?: Uuid;
}

export interface InteractiveTerminalAcquireControlRequest {
  readonly viewerId: string;
  readonly generation: number;
  readonly expectedLeaseVersion?: number;
}

export interface InteractiveTerminalReleaseControlRequest {
  readonly viewerId: string;
  readonly leaseId: Uuid;
  readonly generation: number;
}

export interface InteractiveTerminalWriteFence {
  readonly generation: number;
  readonly leaseId: Uuid;
  readonly viewerId: string;
  readonly operationId: Uuid;
}

export interface InteractiveTerminalInputRequest extends InteractiveTerminalWriteFence {
  readonly text: string;
}

export interface InteractiveTerminalKeysRequest extends InteractiveTerminalWriteFence {
  readonly keys: readonly string[];
}

export interface InteractiveTerminalInterruptRequest extends InteractiveTerminalWriteFence {
  readonly timeoutSeconds?: number;
}

export interface InteractiveTerminalResizeRequest extends InteractiveTerminalWriteFence {
  readonly cols: number;
  readonly rows: number;
}

export interface InteractiveTerminalRecreateRequest {
  readonly expectedGeneration: number;
  readonly operationId: Uuid;
  readonly cols?: number;
  readonly rows?: number;
}

export interface InteractiveTerminalWriteReceipt {
  readonly operationId: Uuid;
  readonly terminalId: Uuid;
  readonly generation: number;
  readonly kind: 'input' | 'keys' | 'interrupt' | 'resize';
  readonly accepted: true;
  readonly status?: string | null;
  readonly turn?: number;
  readonly outcome?: string;
  readonly key?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly recordedAt: IsoDateTime;
}

export interface InteractiveTerminalSubscriptionOptions {
  readonly viewerId?: string;
  readonly onEvent: (event: InteractiveTerminalEvent) => void;
  readonly onClose?: () => void;
}

export interface RuntimeInteractiveTerminalService {
  list(): Promise<readonly InteractiveTerminalSnapshot[]>;
  get(terminalId: Uuid): Promise<InteractiveTerminalSnapshot>;
  create(request: InteractiveTerminalCreateRequest): Promise<InteractiveTerminalSnapshot>;
  readScreen(terminalId: Uuid): Promise<InteractiveTerminalScreenSnapshot>;
  subscribe(
    terminalId: Uuid,
    options: InteractiveTerminalSubscriptionOptions
  ): Promise<() => void>;
  acquireControl(
    terminalId: Uuid,
    request: InteractiveTerminalAcquireControlRequest
  ): Promise<InteractiveTerminalSnapshot>;
  releaseControl(
    terminalId: Uuid,
    request: InteractiveTerminalReleaseControlRequest
  ): Promise<InteractiveTerminalSnapshot>;
  sendInput(
    terminalId: Uuid,
    request: InteractiveTerminalInputRequest
  ): Promise<InteractiveTerminalWriteReceipt>;
  sendKeys(
    terminalId: Uuid,
    request: InteractiveTerminalKeysRequest
  ): Promise<InteractiveTerminalWriteReceipt>;
  interrupt(
    terminalId: Uuid,
    request: InteractiveTerminalInterruptRequest
  ): Promise<InteractiveTerminalWriteReceipt>;
  resize(
    terminalId: Uuid,
    request: InteractiveTerminalResizeRequest
  ): Promise<InteractiveTerminalWriteReceipt>;
  recreate(
    terminalId: Uuid,
    request: InteractiveTerminalRecreateRequest
  ): Promise<InteractiveTerminalSnapshot>;
  closeTerminal(terminalId: Uuid): Promise<InteractiveTerminalSnapshot>;
  dispose(): Promise<void>;
}

export interface RuntimeNativeHistoricalUsageOptions {
  readonly enabled: boolean;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RuntimeNativeHistoricalUsageInfo {
  readonly supported: boolean;
  readonly sessions: number;
  readonly turns: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageSummaryRequest {
  readonly runtimeId: Uuid;
  /** Positive integer between 1 and 365; defaults to 30. */
  readonly days?: number;
  /** Optional UTC ISO reference timestamp; defaults to module clock. */
  readonly now?: IsoDateTime;
}

export interface RuntimeKindUsageSummaryRequest {
  readonly kind: string;
  /** Positive integer between 1 and 365; defaults to 30. */
  readonly days?: number;
  /** Optional UTC ISO reference timestamp; defaults to module clock. */
  readonly now?: IsoDateTime;
}

export interface RuntimeUsageTotals {
  readonly executions: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly running: number;
  readonly successRate: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
}

export interface RuntimeUsageDailyBucket {
  readonly date: string;
  readonly executions: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly interrupted: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageScopeBreakdown {
  readonly scopeId: Uuid;
  readonly executions: number;
  readonly activeExecutions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
  readonly lastUsedAt: IsoDateTime;
}

export interface RuntimeUsageModelBreakdown {
  readonly providerId: string;
  readonly modelId: string;
  readonly variant?: string;
  readonly executions: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly totalTokens: number;
}

export interface RuntimeUsageSummary {
  readonly contractVersion: SideraContractVersion;
  readonly runtimeId: Uuid;
  readonly kind?: string;
  readonly days: number;
  readonly windowStart: IsoDateTime;
  readonly windowEnd: IsoDateTime;
  readonly lastActiveAt?: IsoDateTime;
  readonly activeExecutions: number;
  readonly totals: RuntimeUsageTotals;
  readonly daily: readonly RuntimeUsageDailyBucket[];
  readonly byScope: readonly RuntimeUsageScopeBreakdown[];
  readonly byModel: readonly RuntimeUsageModelBreakdown[];
  readonly nativeUsage?: RuntimeNativeHistoricalUsageInfo;
}

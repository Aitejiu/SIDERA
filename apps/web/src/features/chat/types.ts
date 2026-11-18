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
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly runtimeConfigId?: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly resources: readonly ResourceRef[];
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RoleDraft {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: string;
  readonly runtimeConfigId?: string | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  readonly resources?: readonly ResourceRef[];
}

export interface RuntimeDefaults {
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
}

export interface RuntimeConfigSummary {
  readonly runtimeConfigId: string;
  readonly name: string;
  readonly description: string;
  readonly runtimeId?: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingSelection;
  readonly credentialIds: readonly string[];
  readonly nativeDefaults?: RuntimeDefaults;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface RuntimeConfigDraft {
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId?: string | null;
  readonly model?: ModelSelection | null;
  readonly thinking?: ThinkingSelection | null;
  readonly credentialIds?: readonly string[];
  readonly nativeDefaults?: RuntimeDefaults | null;
}

export interface ResolvedExecutionAssignment {
  readonly role: { readonly roleId: string; readonly revision: number };
  readonly runtimeConfig?: { readonly runtimeConfigId: string; readonly revision: number };
  readonly runtimeId?: string;
  readonly scopeId: string;
  readonly settings: {
    readonly model?: ModelSelection;
    readonly thinking?: ThinkingSelection;
    readonly credentialIds?: readonly string[];
  };
  readonly fieldSources: Readonly<Record<string, string>>;
  readonly runnable: boolean;
  readonly missing: readonly string[];
}

export type ResourceKind = 'skill' | 'mcp' | 'integration' | 'memory';

export interface ResourceRef {
  readonly resourceId: string;
  readonly revision: number;
}

export type ResourceOwnership =
  | { readonly kind: 'shared' }
  | { readonly kind: 'role'; readonly roleId: string };

export type ResourceEncoding = 'utf8' | 'base64';

export interface SkillPackageFileManifest {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
}

export interface SkillPackageManifest {
  readonly format: 'workbench-skill-v1';
  readonly root: 'SKILL.md';
  readonly files: readonly SkillPackageFileManifest[];
  readonly totalBytes: number;
  readonly packageHash: string;
}

export interface McpPackageSummary {
  readonly format: 'workbench-mcp-v1';
  readonly transport: 'stdio' | 'http';
  readonly enabled: boolean;
  readonly digest: string;
  readonly credentialIds: readonly string[];
}

export interface ResourceSummary {
  readonly resourceId: string;
  readonly kind?: ResourceKind;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived: boolean;
  readonly ownership?: ResourceOwnership;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly package?: SkillPackageManifest | McpPackageSummary;
  readonly missing: readonly string[];
  readonly runnable: boolean;
}

export interface ResourceDraftInput {
  readonly kind?: ResourceKind;
  readonly name?: string;
  readonly description?: string;
  readonly ownership?: ResourceOwnership;
  readonly configuration?: Readonly<Record<string, unknown>>;
}

export interface ResourceSourceFile {
  readonly path: string;
  readonly encoding: ResourceEncoding;
  readonly content: string;
}

export interface SkillPackageInput {
  readonly format: 'workbench-skill-v1';
  readonly files: readonly ResourceSourceFile[];
}

export interface SkillPackageRead {
  readonly manifest: SkillPackageManifest;
  readonly files: readonly ResourceSourceFile[];
}

export type CredentialSource = 'macos_keychain' | 'linux_secret_service' | 'native_account';
export type CredentialStatus = 'pending' | 'active' | 'revoked' | 'failed';
export interface CredentialSummary {
  readonly credentialId: string;
  readonly alias: string;
  readonly source: CredentialSource;
  readonly status: CredentialStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly replacesId?: string;
  readonly failureCode?: string;
}

export interface CapabilitySupport {
  readonly status: 'supported' | 'unsupported' | 'unconfirmed';
  readonly reasonCode: string;
  readonly constraints: Readonly<Record<string, unknown>>;
}

export interface RuntimeInstallation {
  readonly runtimeId: string;
  readonly kind: string;
  readonly executablePath: string;
  readonly version: string;
  readonly capabilities: Readonly<Record<string, CapabilitySupport>>;
  readonly registeredAt: string;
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
}
export interface RuntimeModelSelection {
  readonly requestedModel: ModelSelection;
  readonly status: 'matched' | 'mismatch' | 'unverified';
  readonly reasonCode?: string;
}
export interface RuntimeModelInspection {
  readonly contractVersion: string;
  readonly runtimeId: string;
  readonly checkedAt: string;
  readonly status: 'observed' | 'unconfirmed' | 'unsupported';
  readonly providers: readonly RuntimeProviderSummary[];
  readonly models: readonly RuntimeModelSummary[];
  readonly selection?: RuntimeModelSelection;
}
export interface ModelInspectionRequest {
  readonly workspaceDirectory: string;
  readonly scopeId: string;
  readonly providerId?: string;
  readonly credentialId?: string;
  readonly modelId?: string;
  readonly variant?: string;
}

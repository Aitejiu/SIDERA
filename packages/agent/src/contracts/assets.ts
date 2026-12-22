import type {
  MaybePromise,
  McpTransportKind,
  RuntimeCompactionMountConfig,
  RuntimeId,
  RuntimeMcpServerConfig,
  RuntimePermissionMode,
  RuntimeStaticCapabilities
} from './runtime.js';
import type { SecretStorePort } from './secret-store.js';

export type McpValue =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'secret'; readonly secretKey: string };

export interface AssetListOptions {
  readonly includeArchived?: boolean;
}

export interface AssetMutationOptions {
  readonly expectedRevision?: number;
}

interface McpServerRecordBase {
  readonly name: string;
  readonly description?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly archived?: boolean;
  readonly revision?: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface McpStdioServerRecord extends McpServerRecordBase {
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, McpValue>>;
}

export interface McpHttpServerRecord extends McpServerRecordBase {
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, McpValue>>;
}

export type McpServerRecord = McpStdioServerRecord | McpHttpServerRecord;

export interface McpProbeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export interface McpProbeResult {
  readonly ok: boolean;
  readonly transport: McpTransportKind;
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly protocolVersion?: string;
  readonly tools: readonly McpProbeTool[];
  readonly durationMs: number;
  readonly error?: string;
}

export interface DiscoveredHostMcp {
  readonly sourcePath: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly envKeys?: readonly string[];
  readonly headerNames?: readonly string[];
  readonly sensitiveKeys: readonly string[];
}

export interface DiscoverHostMcpOptions {
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  /** Optional explicit config file paths to inspect instead of the default 6 host locations. */
  readonly sources?: readonly string[];
}

export interface McpRegistryProbeOptions {
  readonly secretStore?: SecretStorePort;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly secrets?: readonly string[];
}

export interface McpRegistry {
  upsertServer(
    server: McpServerRecord,
    options?: AssetMutationOptions
  ): MaybePromise<McpServerRecord>;
  getServer(name: string): MaybePromise<McpServerRecord | null>;
  listServers(options?: AssetListOptions): MaybePromise<readonly McpServerRecord[]>;
  setArchived(
    name: string,
    archived: boolean,
    options?: AssetMutationOptions
  ): MaybePromise<McpServerRecord>;
  removeServer(name: string): MaybePromise<boolean>;
  resolveForMount(
    names: readonly string[],
    secretStore: SecretStorePort
  ): Promise<readonly RuntimeMcpServerConfig[]>;
  probeServer(
    nameOrDef: string | McpServerRecord,
    options?: McpRegistryProbeOptions
  ): Promise<McpProbeResult>;
  discoverHostMcpServers(
    options?: DiscoverHostMcpOptions
  ): MaybePromise<readonly DiscoveredHostMcp[]>;
}

export interface SkillEntryRecord {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceDir: string;
  readonly source?: 'managed' | 'external' | 'host';
  readonly registeredAt?: string;
  readonly archived?: boolean;
  readonly revision?: number;
  readonly updatedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DiscoveredHostSkill {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly sourceDir: string;
  readonly skillMdPath: string;
  readonly rootDir: string;
}

export interface DiscoverHostSkillsOptions {
  readonly homeDir?: string;
  readonly directories?: readonly string[];
}

export interface SkillFileEntry {
  readonly path: string;
  readonly content: string | Uint8Array;
}

export type SkillFilesInput =
  | Readonly<Record<string, string | Uint8Array>>
  | readonly SkillFileEntry[];

export interface UpsertSkillInput {
  readonly slug?: string;
  readonly files: SkillFilesInput;
  readonly archived?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface SkillRegistry {
  upsertSkill(input: UpsertSkillInput, options?: AssetMutationOptions): SkillEntryRecord;
  registerSkillDirectory(
    sourceDir: string,
    slug?: string,
    options?: { readonly metadata?: Readonly<Record<string, unknown>> }
  ): SkillEntryRecord;
  listSkills(options?: AssetListOptions): readonly SkillEntryRecord[];
  getSkill(slug: string): SkillEntryRecord | null;
  removeSkill(slug: string): boolean;
  setArchived(
    slug: string,
    archived: boolean,
    options?: AssetMutationOptions
  ): SkillEntryRecord;
  updateSkillMetadata(
    slug: string,
    patch: {
      readonly archived?: boolean;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
    options?: AssetMutationOptions
  ): SkillEntryRecord;
  readSkillFiles(slug: string): Readonly<Record<string, Uint8Array>>;
  computePackageHash(slug: string): string;
  resolveMountEntries(
    slugs: readonly string[]
  ): readonly { readonly slug: string; readonly sourceDir: string }[];
  discoverHostSkills(options?: DiscoverHostSkillsOptions): readonly DiscoveredHostSkill[];
  importHostSkill(sourceDir: string, options?: { readonly slug?: string }): SkillEntryRecord;
}

export interface AgentProfilePermissions {
  readonly mode?: RuntimePermissionMode;
  readonly disallowedTools?: readonly string[];
  readonly writablePaths?: readonly string[];
}

export interface AgentProfile {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly avatar?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly skillSlugs: readonly string[];
  readonly mcpServerNames: readonly string[];
  readonly permissions?: AgentProfilePermissions;
  readonly preferredRuntimeId?: RuntimeId;
  readonly preferredModel?: string;
  readonly preferredProviderId?: string;
  readonly preferredEffort?: string;
  readonly archived?: boolean;
  readonly revision?: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly compaction?: RuntimeCompactionMountConfig;
  readonly nativeAutoMemory?: 'inherit' | 'off';
  readonly pluginIds?: readonly string[];
}

export interface ProfileCompatibilityIssue {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export interface ProfileValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ProfileCompatibilityIssue[];
}

export interface AgentProfileRegistry {
  listPresets(): readonly AgentProfile[];
  listProfiles(options?: AssetListOptions): readonly AgentProfile[];
  getProfile(id: string): AgentProfile | null;
  upsertProfile(profile: AgentProfile, options?: AssetMutationOptions): AgentProfile;
  setArchived(id: string, archived: boolean, options?: AssetMutationOptions): AgentProfile;
  removeProfile(id: string): boolean;
  validateForRuntime(
    profile: AgentProfile,
    capabilities: RuntimeStaticCapabilities
  ): ProfileValidationResult;
}

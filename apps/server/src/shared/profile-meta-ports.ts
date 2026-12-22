export interface EphemeralRoleMetadata {
  readonly demandId: string;
  readonly demandTitle: string;
  readonly spaceId: string;
  archived: boolean;
  readonly createdAt: string;
  archivedAt?: string;
}

export interface RoleMetadata {
  readonly profileId: string;
  studioAuthority: boolean;
  ephemeral?: EphemeralRoleMetadata;
  archived?: boolean;
  revision?: number;
  runtimeConfigId?: string;
  model?: { readonly providerId?: string; readonly modelId: string } | null;
  thinking?: { readonly variant?: string } | null;
  memoryConnectionIds?: readonly string[];
}

export interface RoleMetadataPatch {
  readonly studioAuthority?: boolean;
  readonly archived?: boolean;
  readonly revision?: number;
  readonly runtimeConfigId?: string;
  readonly model?: { readonly providerId?: string; readonly modelId: string } | null;
  readonly thinking?: { readonly variant?: string } | null;
  readonly memoryConnectionIds?: readonly string[];
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds?: readonly string[];
  readonly runtimeConfigName?: string;
  readonly runtimeConfigDescription?: string;
  readonly runtimeConfigArchived?: boolean;
}

export interface RoleMetadataStore {
  get(profileId: string): RoleMetadata;
  setStudioAuthority(profileId: string, studioAuthority: boolean): RoleMetadata;
  update(profileId: string, patch: RoleMetadataPatch): RoleMetadata;
  setEphemeral(
    profileId: string,
    ephemeral: {
      readonly demandId: string;
      readonly demandTitle: string;
      readonly spaceId: string;
      readonly archived?: boolean;
    }
  ): RoleMetadata;
  clearEphemeral(profileId: string): RoleMetadata;
  archiveEphemeralForDemand(demandId: string): readonly string[];
  unarchiveEphemeralForDemand(demandId: string): readonly string[];
  isEphemeralArchived(profileId: string): boolean;
  list(): readonly RoleMetadata[];
  filePath(): string;
}

export type RoleMetadataFacade = RoleMetadataStore;

export interface RuntimeModelRef {
  readonly providerId?: string;
  readonly modelId: string;
}

export interface RuntimeThinkingRef {
  readonly variant?: string;
}

export interface RuntimeConfig {
  readonly runtimeConfigId: string;
  readonly name: string;
  readonly description: string;
  readonly runtimeId: string;
  readonly authSource: 'native_current' | 'workbench_credential';
  readonly credentialIds: readonly string[];
  readonly model?: RuntimeModelRef;
  readonly thinking?: RuntimeThinkingRef;
  readonly archived: boolean;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRuntimeConfigInput {
  readonly runtimeConfigId?: string;
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds?: readonly string[];
  readonly model?: RuntimeModelRef | null;
  readonly thinking?: RuntimeThinkingRef | null;
  readonly archived?: boolean;
  readonly revision?: number;
}

export interface UpdateRuntimeConfigInput {
  readonly name?: string;
  readonly description?: string;
  readonly runtimeId?: string;
  readonly authSource?: 'native_current' | 'workbench_credential';
  readonly credentialIds?: readonly string[];
  readonly model?: RuntimeModelRef | null;
  readonly thinking?: RuntimeThinkingRef | null;
  readonly archived?: boolean;
}

export interface RuntimeConfigStore {
  get(runtimeConfigId: string): RuntimeConfig | null;
  list(includeArchived?: boolean): readonly RuntimeConfig[];
  create(input: CreateRuntimeConfigInput): RuntimeConfig;
  update(runtimeConfigId: string, patch: UpdateRuntimeConfigInput): RuntimeConfig | null;
  ensureDefault(input: {
    readonly runtimeConfigId: string;
    readonly profileId: string;
    readonly name: string;
    readonly description: string;
    readonly runtimeId: string;
  }): RuntimeConfig;
  filePath(): string;
}

export type RuntimeConfigFacade = RuntimeConfigStore;

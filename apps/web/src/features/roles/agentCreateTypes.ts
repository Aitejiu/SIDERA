import type { ExecutionPermissionMode } from '../chat/types.js';

export interface AgentCreateDraft {
  readonly name: string;
  readonly description: string;
  readonly avatar: string | undefined;
  readonly instructions: string;
  readonly runtimeId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly effort: string;
  readonly permissionMode?: ExecutionPermissionMode;
  readonly skillIds: readonly string[];
}

export type AgentDraftPatch = Partial<AgentCreateDraft>;

export const EMPTY_AGENT_DRAFT: AgentCreateDraft = {
  name: '',
  description: '',
  avatar: undefined,
  instructions: '',
  runtimeId: '',
  providerId: '',
  modelId: '',
  effort: '',
  skillIds: []
};

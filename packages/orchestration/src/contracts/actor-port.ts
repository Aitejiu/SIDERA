import type { PermissionPolicy } from './types.js';

export type ActorMcpServerConfig =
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

export interface ActorStreamEvent {
  readonly kind: string;
  readonly text?: string;
  readonly status?: string;
  readonly toolName?: string;
  readonly callId?: string;
  readonly turnId?: string;
  readonly errorMessage?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

export interface ActorTurnRequest {
  readonly runId: string;
  readonly seatId: string;
  readonly sessionKey: string;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly profileId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly prompt: string;
  readonly appendSystemPrompt?: string;
  readonly mcpServers?: readonly ActorMcpServerConfig[];
  readonly effectivePermissions?: PermissionPolicy;
  readonly inputId?: string;
  readonly barrierId?: string;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: ActorStreamEvent) => void;
}

export interface ActorTurnResult {
  readonly assistantText: string;
  readonly outcome?: 'completed' | 'aborted' | 'failed';
  readonly errorMessage?: string;
  readonly sessionKey?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ActorControlOutcome {
  readonly accepted: boolean;
  readonly reason?: string;
}

export interface ActorPort {
  runTurn(request: ActorTurnRequest): Promise<ActorTurnResult>;
  interrupt(sessionKey: string): Promise<ActorControlOutcome>;
  disposeSession(sessionKey: string): Promise<void>;
  dispose(): Promise<void>;
}

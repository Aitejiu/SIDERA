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

export type ActorDeliveryMode = 'send' | 'enqueue_if_busy';

export interface ActorTurnRequest {
  readonly runId: string;
  readonly seatId: string;
  readonly sessionKey: string;
  /** Optional explicit target session ID (e.g. an existing L2 Manager or Peer chat ID). */
  readonly sessionId?: string;
  readonly cwd: string;
  readonly runtimeId: string;
  readonly profileId?: string;
  readonly providerId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly prompt: string;
  readonly appendSystemPrompt?: string;
  readonly mcpServers?: readonly ActorMcpServerConfig[];
  readonly effectivePermissions?: PermissionPolicy;
  readonly env?: Readonly<Record<string, string | null>>;
  readonly deliveryMode?: ActorDeliveryMode;
  readonly inputId?: string;
  readonly barrierId?: string;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: ActorStreamEvent) => void;
}

export interface ActorTurnResult {
  readonly assistantText: string;
  readonly outcome?: 'completed' | 'aborted' | 'failed' | 'queued';
  readonly errorMessage?: string;
  readonly sessionKey?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly queuedInputId?: string;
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

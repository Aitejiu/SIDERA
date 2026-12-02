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
  readonly leaseId: string;
  readonly viewerId: string;
  readonly leaseVersion: number;
  readonly acquiredAt: string;
}

export interface InteractiveTerminalSnapshot {
  readonly terminalId: string;
  readonly runtimeId: string;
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
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export interface InteractiveTerminalScreenSnapshot {
  readonly terminalId: string;
  readonly generation: number;
  readonly cols: number;
  readonly rows: number;
  readonly text: string;
  readonly complete: boolean;
  readonly how: string;
  readonly why?: string | null;
  readonly capturedAt: string;
}

export type InteractiveTerminalEvent =
  | {
      readonly type: 'snapshot';
      readonly sequence: number;
      readonly terminalId: string;
      readonly generation: number;
      readonly occurredAt: string;
      readonly snapshot: InteractiveTerminalSnapshot;
      readonly screen: InteractiveTerminalScreenSnapshot;
    }
  | {
      readonly type: 'output';
      readonly sequence: number;
      readonly terminalId: string;
      readonly generation: number;
      readonly occurredAt: string;
      readonly data: string;
      readonly encoding: 'utf8';
    }
  | {
      readonly type: 'state';
      readonly sequence: number;
      readonly terminalId: string;
      readonly generation: number;
      readonly occurredAt: string;
      readonly snapshot: InteractiveTerminalSnapshot;
    }
  | {
      readonly type: 'lease';
      readonly sequence: number;
      readonly terminalId: string;
      readonly generation: number;
      readonly occurredAt: string;
      readonly control: InteractiveTerminalControlLease | null;
      readonly leaseVersion: number;
    };

export interface InteractiveTerminalCreateRequest {
  readonly runtimeId: string;
  readonly directory: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly operationId?: string;
}

export interface InteractiveTerminalAcquireControlRequest {
  readonly viewerId: string;
  readonly generation: number;
  readonly expectedLeaseVersion?: number;
}

export interface InteractiveTerminalReleaseControlRequest {
  readonly viewerId: string;
  readonly leaseId: string;
  readonly generation: number;
}

export interface InteractiveTerminalWriteFence {
  readonly generation: number;
  readonly leaseId: string;
  readonly viewerId: string;
  readonly operationId: string;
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
  readonly operationId: string;
  readonly cols?: number;
  readonly rows?: number;
}

export interface InteractiveTerminalWriteReceipt {
  readonly operationId: string;
  readonly terminalId: string;
  readonly generation: number;
  readonly kind: 'input' | 'keys' | 'interrupt' | 'resize';
  readonly accepted: true;
  readonly status?: string | null;
  readonly turn?: number;
  readonly outcome?: string;
  readonly key?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly recordedAt: string;
}

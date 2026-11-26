import type { ModelSelection } from './contracts.js';
import type {
  NativeEvent,
  NativeInboxItem,
  NativeMessagesPage,
  NativePermissionRequest,
  NativeSessionInfo,
  NativeSessionMessage
} from './adapters/opencode/protocol.js';

/**
 * Internal Runtime -> native bridge for a single owned Session. It is never
 * exported from the package entry point and is not part of `workbench.v1`.
 * Product callers can only reach it through the authorized gateway.
 */
export interface NativeExecutionPort {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  /** True only for the original preparation's live process, not a fallback. */
  readonly originalProcessAvailable?: boolean;
  /** Existing local process metadata read; never spawns. */
  info?(): Promise<{ readonly version: string; readonly pid: number }>;
  /** Synchronous check that the captured process is still the managed original. */
  originalProcessCurrent?(): boolean;
  /** Read-only native turn snapshot; only adapters with a proven port implement it. */
  turnSnapshot?(input: { readonly fromMessageId: string }): Promise<unknown>;
  readSession(): Promise<NativeSessionInfo>;
  listMessages(order?: 'asc' | 'desc'): Promise<readonly NativeSessionMessage[]>;
  listMessagesPage(options?: {
    readonly order?: 'asc' | 'desc';
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<NativeMessagesPage>;
  getMessage(messageId: string): Promise<NativeSessionMessage>;
  prompt(input: {
    readonly messageId: string;
    readonly text: string;
    readonly images?: readonly {
      readonly mimeType: 'image/png';
      readonly data: Uint8Array;
    }[];
    readonly delivery?: 'queue' | 'steer';
    readonly signal?: AbortSignal;
    /** Only the explicit recovery control may request a Native resume. */
    readonly resume?: boolean;
  }): Promise<{ readonly id: string; readonly sessionID: string }>;
  listInbox(): Promise<readonly NativeInboxItem[]>;
  listPermissionRequests(): Promise<readonly NativePermissionRequest[]>;
  replyPermission(
    requestId: string,
    decision: 'once' | 'always' | 'reject',
    message?: string
  ): Promise<void>;
  subscribe(options?: {
    readonly signal?: AbortSignal;
    readonly onOpen?: () => void;
    readonly onConnected?: () => void;
  }): AsyncGenerator<NativeEvent>;
  interrupt(options?: { readonly resume?: boolean }): Promise<{ readonly interrupted: boolean }>;
  /**
   * Switch the owned Session to the new preparation's route and metadata. The
   * caller must confirm the readback before updating local ownership.
   */
  rebind(input: {
    readonly model: ModelSelection;
    readonly agentId: string;
    readonly preparationId: string;
    readonly snapshotHash: string;
    readonly directory: string;
  }): Promise<void>;
}

export interface NativeRecoveryPort extends NativeExecutionPort {
  /** True only while the execution's original preparation process is managed. */
  readonly originalProcessAvailable: boolean;
  /** Managed, definitively closed, or not provable from another facade. */
  readonly originalProcessState: 'managed' | 'closed' | 'unknown';
}

export interface NativeExecutionPortProvider {
  openExecutionPort(nativeSessionId: string, preparationId: string): Promise<NativeExecutionPort>;
  /** Existing facade/process only; never creates a facade or fallback candidate. */
  openExistingExecutionPort?(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeExecutionPort | undefined>;
  /**
   * Open a transport to the original owned Session through a verified matching
   * live context. Prompt remains available only for the explicit recovery
   * control after the caller has confirmed the original accepted input.
   */
  openRecoveryPort(
    nativeSessionId: string,
    preparationId: string
  ): Promise<NativeRecoveryPort>;
}

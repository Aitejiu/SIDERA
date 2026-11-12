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
    readonly delivery?: 'queue' | 'steer';
    readonly signal?: AbortSignal;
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
  interrupt(): Promise<{ readonly interrupted: boolean }>;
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

export interface NativeExecutionPortProvider {
  openExecutionPort(nativeSessionId: string, preparationId: string): Promise<NativeExecutionPort>;
}

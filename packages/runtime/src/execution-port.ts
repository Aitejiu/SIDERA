import type {
  RuntimeCompactionReceipt,
  RuntimeCompactionRequest
} from './contracts.js';
import type { OarLiveSessionHandle } from './oar/session-service.js';
import type { RuntimeSessionRow } from './store.js';

/**
 * Internal module-only bridge allowing `RuntimeExecutionService` to open and
 * inspect live OAR sessions managed by `OarNativeSessionService` without
 * exposing raw OAR `Session` handles on any public API (`R1-05`).
 */
export interface OarExecutionPortProvider {
  openLiveSession(
    nativeSessionId: string,
    preparationId: string,
    options?: {
      readonly signal?: AbortSignal;
      readonly sessionEnvironment?: Readonly<Record<string, string>>;
      readonly prependPath?: readonly string[];
    }
  ): Promise<OarLiveSessionHandle>;
  getExistingLiveSession(nativeSessionId: string): OarLiveSessionHandle | undefined;
  getLiveSessionByHandleId(handleId: string): OarLiveSessionHandle | undefined;
  /** Single persisted-session ownership & authorizer check for compaction (`DSX1-R1-02`). */
  authorizeCompaction(request: RuntimeCompactionRequest): {
    readonly row: RuntimeSessionRow;
    readonly workspaceDirectory: string;
  };
  /** Executes compaction after durable operation/claim reservation (`DSX1-R1-02`). */
  executeCompaction(request: RuntimeCompactionRequest): Promise<RuntimeCompactionReceipt>;
  /** Synchronously marks the session service closing and aborts pending session opens (`R2-09`). */
  beginClose(): void;
}

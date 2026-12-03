import type { OarLiveSessionHandle } from './oar/session-service.js';

/**
 * Internal module-only bridge allowing `RuntimeExecutionService` to open and
 * inspect live OAR sessions managed by `OarNativeSessionService` without
 * exposing raw OAR `Session` handles on any public API (`R1-05`).
 */
export interface OarExecutionPortProvider {
  openLiveSession(
    nativeSessionId: string,
    preparationId: string,
    options?: { readonly signal?: AbortSignal }
  ): Promise<OarLiveSessionHandle>;
  getExistingLiveSession(nativeSessionId: string): OarLiveSessionHandle | undefined;
  getLiveSessionByHandleId(handleId: string): OarLiveSessionHandle | undefined;
  /** Synchronously marks the session service closing and aborts pending session opens (`R2-09`). */
  beginClose(): void;
}

/**
 * Internal Runtime execution port types backed by `@botiverse/oar` sessions.
 * Never exported from `@workbench/runtime`'s public package entry point.
 */
import type { OarLiveSessionHandle } from './oar/session-service.js';

export interface OarExecutionPortProvider {
  openLiveSession(nativeSessionId: string, preparationId: string): Promise<OarLiveSessionHandle>;
  getExistingLiveSession(nativeSessionId: string): OarLiveSessionHandle | undefined;
}

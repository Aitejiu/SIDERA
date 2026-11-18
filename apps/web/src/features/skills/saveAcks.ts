import type { ResourceSummary } from '../chat/types.js';
import type { DraftPackageFile } from './packageFiles.js';

/**
 * Skills-scoped, in-memory handoff for one successful package save. It lets a
 * remounted editor consume the ACK and the exact submitted file baseline
 * without persisting another source of truth or changing the public API.
 */
export interface SkillSaveAck {
  readonly resourceId: string;
  readonly revision: number;
  readonly files: readonly DraftPackageFile[];
  readonly summary: ResourceSummary;
  readonly editVersion: number;
  readonly tokenId: number;
}

const pending = new Map<string, SkillSaveAck>();
const listeners = new Map<string, Set<() => void>>();

function emit(resourceId: string): void {
  for (const listener of listeners.get(resourceId) ?? []) listener();
}

export function publishSkillSaveAck(ack: SkillSaveAck): void {
  pending.set(ack.resourceId, ack);
  emit(ack.resourceId);
}

export function readSkillSaveAck(resourceId: string): SkillSaveAck | undefined {
  return pending.get(resourceId);
}

export function clearSkillSaveAck(resourceId: string, tokenId?: number): void {
  const ack = pending.get(resourceId);
  if (ack === undefined) return;
  if (tokenId !== undefined && ack.tokenId !== tokenId) return;
  pending.delete(resourceId);
  emit(resourceId);
}

export function subscribeSkillSaveAck(resourceId: string, listener: () => void): () => void {
  const set = listeners.get(resourceId) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(resourceId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(resourceId);
  };
}

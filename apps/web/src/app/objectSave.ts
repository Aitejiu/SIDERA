import { useCallback, useSyncExternalStore } from 'react';

import { objectEditVersion } from './objectDrafts.js';

export interface ObjectSaveToken {
  readonly key: string;
  readonly id: number;
  readonly editVersion: number;
}

const inFlight = new Map<string, ObjectSaveToken>();
const listeners = new Map<string, Set<() => void>>();
let nextId = 0;

function emit(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

export function subscribeObjectSave(key: string, listener: () => void): () => void {
  const set = listeners.get(key) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}

export function isObjectSaving(key: string): boolean {
  return inFlight.has(key);
}

export function beginObjectSave(key: string): ObjectSaveToken | null {
  if (inFlight.has(key)) return null;
  const token: ObjectSaveToken = {
    key,
    id: ++nextId,
    editVersion: objectEditVersion(key)
  };
  inFlight.set(key, token);
  emit(key);
  return token;
}

export interface ObjectSaveSettlement {
  /** An edit occurred after this submit snapshot. */
  readonly editedSince: boolean;
  /** The token still owned the in-flight slot when it settled. */
  readonly current: boolean;
}

export function completeObjectSave(token: ObjectSaveToken): ObjectSaveSettlement {
  const current = inFlight.get(token.key);
  if (current?.id !== token.id) {
    return { editedSince: true, current: false };
  }
  inFlight.delete(token.key);
  emit(token.key);
  return {
    editedSince: objectEditVersion(token.key) !== token.editVersion,
    current: true
  };
}

export function useObjectSaving(key: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeObjectSave(key, listener),
    [key]
  );
  const getSnapshot = useCallback(() => isObjectSaving(key), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function clearAllObjectSaves(): void {
  inFlight.clear();
  for (const key of [...listeners.keys()]) emit(key);
}

import { afterEach, describe, expect, it } from 'vitest';

import {
  beginObjectSave,
  clearAllObjectSaves,
  completeObjectSave,
  isObjectSaving
} from '../src/app/objectSave.js';
import { bumpObjectEditVersion, clearAllDrafts } from '../src/app/objectDrafts.js';

afterEach(() => {
  clearAllObjectSaves();
  clearAllDrafts();
});

describe('per-object save ownership', () => {
  it('allows one in-flight save per object and reports edits made after begin', () => {
    const key = 'role:one:settings';
    const token = beginObjectSave(key);
    expect(token).not.toBeNull();
    expect(isObjectSaving(key)).toBe(true);
    expect(beginObjectSave(key)).toBeNull();
    bumpObjectEditVersion(key);
    expect(completeObjectSave(token!)).toEqual({ editedSince: true, current: true });
    expect(isObjectSaving(key)).toBe(false);
    expect(beginObjectSave(key)).not.toBeNull();
  });

  it('does not let a stale token release a newer save slot', () => {
    const key = 'runtime-config:one:settings';
    const first = beginObjectSave(key)!;
    expect(completeObjectSave(first)).toEqual({ editedSince: false, current: true });
    const second = beginObjectSave(key)!;
    expect(completeObjectSave(first)).toEqual({ editedSince: true, current: false });
    expect(isObjectSaving(key)).toBe(true);
    expect(completeObjectSave(second)).toEqual({ editedSince: false, current: true });
  });
});

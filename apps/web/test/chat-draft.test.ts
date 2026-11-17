import { describe, expect, it } from 'vitest';

import { draftAfterAck, isDirectoryCommand } from '../src/features/chat/draft.js';

describe('chat draft acknowledgement', () => {
  it('clears only the exact submitted snapshot', () => {
    expect(draftAfterAck('hello', 'hello')).toBe('');
    expect(draftAfterAck('hello, new edit', 'hello')).toBe('hello, new edit');
    expect(draftAfterAck('', 'hello')).toBe('');
  });

  it('keeps /cd input out of ordinary chat submission', () => {
    expect(isDirectoryCommand('/cd /tmp/project')).toBe(true);
    expect(isDirectoryCommand('  /cd ../project')).toBe(true);
    expect(isDirectoryCommand('/cd')).toBe(true);
    expect(isDirectoryCommand('please /cd later')).toBe(false);
  });
});

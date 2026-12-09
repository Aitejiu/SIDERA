import { describe, expect, it } from 'vitest';

import { acpToolRename } from '../src/execution-service.js';

function frame(update: Record<string, unknown>): unknown {
  return {
    kind: 'frame',
    sessionId: 'session-1',
    body: { native: { params: { update } } }
  };
}

describe('UX-HANDY-3 ACP raw tool name upgrade', () => {
  it('resolves a concrete title from a later tool_call_update when the start name was generic', () => {
    expect(
      acpToolRename(
        frame({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-1',
          title: 'devnote-mcp_list_devnotes'
        }),
        'execute'
      )
    ).toEqual({ toolCallId: 'call-1', name: 'devnote-mcp_list_devnotes' });
  });

  it('strips progress prefixes and ignores empty or generic titles', () => {
    expect(
      acpToolRename(
        frame({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-2',
          title: 'Running: devnote-mcp_list_devnotes'
        }),
        'other'
      )
    ).toEqual({ toolCallId: 'call-2', name: 'devnote-mcp_list_devnotes' });
    expect(
      acpToolRename(
        frame({ sessionUpdate: 'tool_call_update', toolCallId: 'call-3', title: 'Running:' }),
        'tool'
      )
    ).toBeUndefined();
    expect(
      acpToolRename(
        frame({ sessionUpdate: 'tool_call_update', toolCallId: 'call-4', title: 'execute' }),
        'execute'
      )
    ).toBeUndefined();
  });

  it('does not upgrade a concrete start name and tolerates missing raw events', () => {
    expect(
      acpToolRename(
        frame({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-5',
          title: 'devnote-mcp_list_devnotes'
        }),
        'read_file'
      )
    ).toBeUndefined();
    expect(acpToolRename(undefined, 'execute')).toBeUndefined();
    expect(acpToolRename({ kind: 'response' }, 'execute')).toBeUndefined();
    expect(
      acpToolRename(frame({ sessionUpdate: 'agent_message_chunk', title: 'x' }), 'execute')
    ).toBeUndefined();
  });
});

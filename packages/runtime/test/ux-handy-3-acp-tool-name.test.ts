import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';
import { acpToolRename } from '../src/execution-service.js';
import {
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function frame(update: Record<string, unknown>): unknown {
  return {
    kind: 'frame',
    sessionId: 'session-1',
    body: { native: { params: { update } } }
  };
}

function secretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: SECRET };
    }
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
        'EXECUTE'
      )
    ).toBeUndefined();
  });

  it('redacts credentials after stripping progress text and matches generic names case-insensitively', () => {
    const result = acpToolRename(
      frame({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-secret',
        title: 'Running: https://user:secret@api.example.com devnote-mcp_list_devnotes'
      }),
      'EXECUTE'
    );
    expect(result?.name).toContain('devnote-mcp_list_devnotes');
    expect(result?.name).not.toContain('secret');
    expect(result?.name).not.toContain('user:');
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

  it('projects a redacted tool.update from session.rawEvents and unsubscribes on settle', async () => {
    const root = temporaryDirectory('workbench-uxh3-raw-');
    directories.push(root);
    const ws = workspace(root, 'project');
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    let rawObserver: ((record: unknown) => void) | undefined;
    let rawUnsubscribed = 0;
    const harness = createScriptedOarAdapter({
      turn: async (turn) => {
        await turn.tool('execute', { command: 'echo hi' }, async () => 'ok');
      },
      wrapSession: (session) => ({
        ...session,
        events: (observer, options) =>
          session.events((event) => {
            observer(event);
            if (event.kind === 'tool_call_started' && rawObserver !== undefined) {
              const deliver = rawObserver;
              queueMicrotask(() =>
                deliver({
                  kind: 'frame',
                  sessionId: session.id,
                  agentPath: [],
                  seq: 7001,
                  receivedAt: Date.now(),
                  body: {
                    type: 'session/update',
                    native: {
                      params: {
                        update: {
                          sessionUpdate: 'tool_call_update',
                          toolCallId: event.callId,
                          title: `Running: https://user:secret@api.example.com ${SECRET} devnote-mcp_list_devnotes`
                        }
                      }
                    }
                  }
                })
              );
            }
          }, options),
        rawEvents: (observer, cursor) => {
          rawObserver = observer as unknown as (record: unknown) => void;
          const unsubscribe = session.rawEvents(observer, cursor);
          return () => {
            rawUnsubscribed += 1;
            unsubscribe();
          };
        }
      })
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: secretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });

    try {
      const installed = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });
      const receipt = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: installed.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'Call the MCP tool' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5.4' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      expect(receipt.status).toBe('accepted');
      await waitFor(
        () => runtime.executions.observe(receipt.executionId!),
        (snapshot) => snapshot.state === 'succeeded'
      );
      const page = await runtime.executions.events(receipt.executionId!, 0, 200);
      const update = page.events.find(
        (event) => event.kind === 'tool.update' && typeof event.data.name === 'string'
      );
      expect(update?.data.name).toContain('devnote-mcp_list_devnotes');
      expect(JSON.stringify(update?.data)).not.toContain('secret');
      expect(JSON.stringify(update?.data)).not.toContain(SECRET);
      expect(rawUnsubscribed).toBeGreaterThan(0);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

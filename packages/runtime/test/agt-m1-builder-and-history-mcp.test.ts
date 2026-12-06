import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  validateSkillPackage,
  type RuntimeDatabase,
  type RuntimeHandoffTurn,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import { WORKBENCH_SKILLS_MCP_SERVER_NAME } from '../src/oar/skill-mcp-server.js';
import {
  createScriptedOarAdapter,
  temporaryDirectory,
  waitFor,
  workspace
} from './oar-test-helpers.js';

const SCOPE_ID = '22222222-2222-4222-8222-222222222222';
const dirs: string[] = [];

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function secretReader(): RuntimeSecretReader {
  return {
    async read(_ctx, credentialId) {
      return { credentialId, version: 1, value: 'unused-secret' };
    }
  };
}

async function mcpJsonRpc(
  url: string,
  headers: Readonly<Record<string, string>>,
  method: string,
  params?: Record<string, unknown>,
  id = 1
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params })
    })
  });
  const text = await response.text();
  if (response.status !== 200) return { status: response.status, body: { raw: text } };
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return { status: response.status, body: JSON.parse(trimmed) as Record<string, unknown> };
  }
  const dataLine = trimmed
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('data:'));
  if (dataLine === undefined) throw new Error(`Unexpected MCP response: ${text}`);
  return {
    status: response.status,
    body: JSON.parse(dataLine.slice('data:'.length).trim()) as Record<string, unknown>
  };
}

function handoffTurns(count: number): RuntimeHandoffTurn[] {
  return Array.from({ length: count }, (_, index) => ({
    turnNumber: index + 1,
    inputId: randomUUID(),
    userText: `historical user ${index + 1}`,
    assistantText: `historical assistant ${index + 1}`,
    createdAt: `2026-12-05T00:00:${String(index).padStart(2, '0')}.000Z`
  }));
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('AGT-M1 runtime handoff history MCP and full-CLI builder_readonly', () => {
  it('advertises builderReadOnly for the six main CLIs and preserves Claude settings with a partial exclusion', async () => {
    const root = temporaryDirectory('workbench-agt-m1-runtime-');
    dirs.push(root);
    const ws = workspace(root, 'workspace');
    const db = createDb();
    const harness = createScriptedOarAdapter({
      overrideSessionId: (_kind, _inst, options, def) => options.resume ?? def
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: secretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });
    try {
      const kinds = ['opencode', 'codex', 'claude', 'antigravity', 'pi', 'dsh'] as const;
      const installations = new Map<string, { runtimeId: string }>();
      for (const kind of kinds) {
        const installed = await runtime.installations.register({
          executablePath: `/opt/${kind}`,
          kind
        });
        installations.set(kind, installed);
        expect(installed.capabilities.execution?.constraints?.builderReadOnly).toBe(true);
      }
      const kimi = await runtime.installations.register({
        executablePath: '/opt/kimi',
        kind: 'kimi'
      });
      expect(kimi.capabilities.execution?.constraints?.builderReadOnly).not.toBe(true);

      const startBuilder = async (kind: (typeof kinds)[number], modelId: string) =>
        runtime.executions.start({
          operationId: randomUUID(),
          runtimeId: installations.get(kind)!.runtimeId,
          workspaceDirectory: ws,
          input: { text: `builder ${kind}` },
          settings: {
            roleRevision: 1,
            permissionProfile: 'builder_readonly',
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'synthetic', modelId },
            instructions: ['builder system prompt'],
            skills: [],
            mcp: []
          }
        });

      const claudeStart = await startBuilder('claude', 'claude-sonnet-4-6');
      expect(claudeStart.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(claudeStart.executionId!)).state,
        (state) => state === 'succeeded'
      );
      expect(harness.openedSessions[0]).toMatchObject({
        kind: 'claude',
        options: {
          userConfiguration: { exclude: ['instructions', 'mcp'] },
          launchArgs: ['--permission-mode', 'plan']
        }
      });
      expect(harness.openedSessions[0]?.options.disallowedTools).toEqual(
        expect.arrayContaining(['Bash', 'Write', 'Edit'])
      );

      for (const kind of ['opencode', 'codex', 'antigravity', 'pi', 'dsh'] as const) {
        const started = await startBuilder(kind, 'synthetic-model');
        expect(started.status, kind).toBe('accepted');
        await waitFor(
          async () => (await runtime.executions.observe(started.executionId!)).state,
          (state) => state === 'succeeded'
        );
        const opened = harness.openedSessions[harness.openedSessions.length - 1]!;
        expect(opened.kind, kind).toBe(kind);
        expect(opened.context?.builderReadOnly, kind).toBe(true);
        expect(opened.options.userConfiguration, kind).toBeUndefined();
      }
      const antigravityOpen = harness.openedSessions.find(
        (session) => session.kind === 'antigravity'
      );
      expect(antigravityOpen?.options.disallowedTools).toEqual(
        expect.arrayContaining(['Bash', 'Write', 'Edit'])
      );
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('mounts read_earlier_chat_turns over loopback HTTP MCP with paging and skips it when credentials are refused', async () => {
    const root = temporaryDirectory('workbench-agt-m1-history-');
    dirs.push(root);
    const ws = workspace(root, 'workspace');
    const db = createDb();
    const harness = createScriptedOarAdapter({
      refusedSessionOptions: (kind) =>
        kind === 'antigravity'
          ? { mcpServerCredentials: 'antigravity refuses credentialed MCP' }
          : {}
    });
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: secretReader(),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });
    try {
      const opencode = await runtime.installations.register({
        executablePath: '/opt/opencode',
        kind: 'opencode'
      });
      const antigravity = await runtime.installations.register({
        executablePath: '/opt/antigravity',
        kind: 'antigravity'
      });
      const start = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: opencode.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'continue the conversation' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'synthetic', modelId: 'model-1' },
          instructions: [],
          skills: [],
          mcp: []
        },
        handoffHistory: handoffTurns(25)
      });
      expect(start.status).toBe('accepted');
      await waitFor(
        async () => (await runtime.executions.observe(start.executionId!)).state,
        (state) => state === 'succeeded'
      );

      const opened = harness.openedSessions.at(-1)!;
      const historyServer = opened.options.mcpServers?.find(
        (server) => server.name === WORKBENCH_SKILLS_MCP_SERVER_NAME
      );
      expect(historyServer).toBeDefined();
      if (historyServer === undefined || !('type' in historyServer) || historyServer.type !== 'http') {
        throw new Error('Expected the history MCP server');
      }
      const headers = historyServer.headers ?? {};
      const listed = await mcpJsonRpc(historyServer.url, headers, 'tools/list', {}, 1);
      expect(listed.status).toBe(200);
      const toolNames = (
        (listed.body.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []
      ).map((tool) => tool.name);
      expect(toolNames).toContain('read_earlier_chat_turns');

      const firstPage = await mcpJsonRpc(
        historyServer.url,
        headers,
        'tools/call',
        {
          name: 'read_earlier_chat_turns',
          arguments: { beforeTurn: 20, limit: 2 }
        },
        2
      );
      expect(firstPage.status).toBe(200);
      const firstText = String(
        (firstPage.body.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]
          ?.text ?? ''
      );
      expect(firstText).toContain('historical user 18');
      expect(firstText).toContain('historical assistant 19');
      expect(firstText).not.toContain('historical user 17');
      expect(firstText).toContain('hasMore: true');
      expect(firstText).toContain('nextBeforeTurn: 18');

      const secondPage = await mcpJsonRpc(
        historyServer.url,
        headers,
        'tools/call',
        {
          name: 'read_earlier_chat_turns',
          arguments: { beforeTurn: 18, limit: 2 }
        },
        3
      );
      const secondText = String(
        (secondPage.body.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]
          ?.text ?? ''
      );
      expect(secondText).toContain('historical user 16');
      expect(secondText).toContain('historical assistant 17');
      expect(secondText).toContain('oldestTurnNumber: 16');

      // A CLI that refuses credentialed MCP must still open successfully; the
      // first-turn inline handoff remains available without the local server.
      const skipped = await runtime.executions.start({
        operationId: randomUUID(),
        runtimeId: antigravity.runtimeId,
        workspaceDirectory: ws,
        input: { text: 'continue without the MCP tool' },
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'synthetic', modelId: 'model-2' },
          instructions: [],
          skills: [],
          mcp: []
        },
        handoffHistory: handoffTurns(3)
      });
      expect(skipped.status).toBe('accepted');
      const antigravityOpen = harness.openedSessions.at(-1)!;
      expect(
        antigravityOpen.options.mcpServers?.some(
          (server) => server.name === WORKBENCH_SKILLS_MCP_SERVER_NAME
        ) ?? false
      ).toBe(false);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('degrades UTF-8 mounted skills inline when live MCP credentials are refused, and fails closed for binary skills', async () => {
    const root = temporaryDirectory('workbench-agt-m1-skill-failclosed-');
    dirs.push(root);
    const ws = workspace(root, 'workspace');
    const db = createDb();
    const harness = createScriptedOarAdapter();
    let refuseCredentials = false;
    const adapter = {
      ...harness.adapter,
      refusedSessionOptions: async () =>
        refuseCredentials
          ? { mcpServerCredentials: 'live CLI refuses credentialed MCP' }
          : {}
    };
    const skillBody = [
      '---',
      'name: release-checklist',
      'description: "Verify the release."',
      '---',
      '',
      'INLINE_BODY'
    ].join('\n');
    const validatedSkill = validateSkillPackage({
      format: 'workbench-skill-v1',
      files: [{ path: 'SKILL.md', encoding: 'utf8', content: skillBody }]
    });
    const validatedBinarySkill = validateSkillPackage({
      format: 'workbench-skill-v1',
      files: [
        { path: 'SKILL.md', encoding: 'utf8', content: skillBody.replace('release-checklist', 'binary-skill') },
        { path: 'image.png', encoding: 'base64', content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4o8AAAAASUVORK5CYII=' }
      ]
    });
    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, selection) {
        return {
          skills: selection.skills.map((pin) => {
            const pkg = pin.name === 'binary-skill' ? validatedBinarySkill : validatedSkill;
            return {
              pin,
              package: {
                format: 'workbench-skill-v1',
                files: pkg.files.map((file) => ({
                  path: file.path,
                  encoding: file.encoding,
                  content: file.content
                }))
              }
            };
          }),
          mcp: []
        };
      }
    };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: secretReader(),
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: adapter
    });
    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const prepared = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'synthetic', modelId: 'model-1' },
          instructions: [],
          skills: [
            {
              name: 'release-checklist',
              resourceId: randomUUID(),
              revision: 1,
              digest: validatedSkill.manifest.packageHash
            }
          ],
          mcp: []
        }
      });
      refuseCredentials = true;
      await runtime.nativeSessions.createSession({ preparationId: prepared.preparationId });
      const opened = harness.openedSessions.at(-1)!;
      expect(opened.options.appendSystemPrompt).toContain(
        '<workbench_mounted_skill name="release-checklist">'
      );
      expect(opened.options.appendSystemPrompt).toContain('INLINE_BODY');
      expect(
        opened.options.mcpServers?.some(
          (server) => server.name === WORKBENCH_SKILLS_MCP_SERVER_NAME
        ) ?? false
      ).toBe(false);

      const binaryPrepared = await (async () => {
        refuseCredentials = false;
        return runtime.nativeSessions.prepare({
          runtimeId: codex.runtimeId,
          scopeId: SCOPE_ID,
          workspaceDirectory: ws,
          settings: {
            roleRevision: 1,
            scopeId: SCOPE_ID,
            authSource: 'native_current',
            model: { providerId: 'synthetic', modelId: 'model-1' },
            instructions: [],
            skills: [
              {
                name: 'binary-skill',
                resourceId: randomUUID(),
                revision: 1,
                digest: validatedBinarySkill.manifest.packageHash
              }
            ],
            mcp: []
          }
        });
      })();
      refuseCredentials = true;
      await expect(
        runtime.nativeSessions.createSession({ preparationId: binaryPrepared.preparationId })
      ).rejects.toMatchObject({ reasonCode: 'skills_unsupported' });
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('reserves the workbench-skills MCP name even when the role has no skills', async () => {
    const root = temporaryDirectory('workbench-agt-m1-mcp-name-');
    dirs.push(root);
    const ws = workspace(root, 'workspace');
    const db = createDb();
    const harness = createScriptedOarAdapter();
    const validatedMcp = validateMcpDefinition({
      format: 'workbench-mcp-v1',
      transport: 'stdio',
      enabled: true,
      command: ['/bin/echo']
    });
    const resourceReader: RuntimeResourceReader = {
      async read(_ctx, selection) {
        return {
          skills: [],
          mcp: selection.mcp.map((pin) => ({
            pin,
            definition: {
              definition: validatedMcp.definition,
              digest: validatedMcp.digest,
              credentialIds: []
            }
          }))
        };
      }
    };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader: secretReader(),
      resourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter
    });
    try {
      const codex = await runtime.installations.register({
        executablePath: '/opt/codex',
        kind: 'codex'
      });
      const prepared = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'synthetic', modelId: 'model-1' },
          instructions: [],
          skills: [],
          mcp: [
            {
              name: WORKBENCH_SKILLS_MCP_SERVER_NAME,
              transport: 'stdio',
              resourceId: randomUUID(),
              revision: 1,
              digest: validatedMcp.digest,
              enabled: true
            }
          ]
        }
      });
      await runtime.nativeSessions.createSession({
        preparationId: prepared.preparationId,
        handoffHistory: handoffTurns(3)
      });
      const opened = harness.openedSessions.at(-1)!;
      const names = opened.options.mcpServers?.map((server) => server.name) ?? [];
      expect(names).toContain(WORKBENCH_SKILLS_MCP_SERVER_NAME);
      expect(names).toEqual(
        expect.arrayContaining([expect.stringMatching(/^mcp_workbench-skills_[0-9a-f]{8}$/)])
      );
      expect(new Set(names).size).toBe(names.length);
    } finally {
      await runtime.close();
      db.close();
    }
  });
});

import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { Event as OarEvent, EventObserver } from '@botiverse/oar';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  validateMcpDefinition,
  type McpDefinition,
  type RuntimeDatabase,
  type RuntimeResourceReader
} from '../src/index.js';
import {
  SCOPE_ID,
  createScriptedOarAdapter,
  temporaryDirectory,
  workspace
} from './oar-test-helpers.js';

const directories: string[] = [];

function trackedDir(prefix = 'workbench-oar-mcp-slug-'): string {
  const dir = temporaryDirectory(prefix);
  directories.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

afterEach(() => {
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function prepareWithNames(names: readonly string[]) {
  const root = trackedDir();
  const ws = workspace(root, 'project');
  const db = createDb();
  const stdioDef: McpDefinition = {
    format: 'workbench-mcp-v1',
    transport: 'stdio',
    command: ['/usr/bin/env', 'echo'],
    enabled: true
  };
  const httpDef: McpDefinition = {
    format: 'workbench-mcp-v1',
    transport: 'http',
    url: 'http://127.0.0.1:9999/mcp',
    enabled: true
  };
  const validatedStdio = validateMcpDefinition(stdioDef);
  const validatedHttp = validateMcpDefinition(httpDef);
  const ids = names.map(() => randomUUID());
  const resourceReader: RuntimeResourceReader = {
    async read(_ctx, selection) {
      return {
        skills: [],
        mcp: selection.mcp.map((pin) => ({
          pin,
          definition:
            pin.resourceId === ids[0] ? validatedStdio : validatedHttp
        }))
      };
    }
  };
  const observers: EventObserver[] = [];
  const harness = createScriptedOarAdapter({
    wrapSession: (base) => ({
      ...base,
      events: (observer, opts) => {
        observers.push(observer);
        return base.events(observer, opts);
      }
    })
  });
  const runtime = createRuntimeModule({
    database: db as unknown as RuntimeDatabase,
    dataRoot: path.join(root, 'runtime'),
    secretReader: {
      async read() {
        throw new Error('unused secret reader');
      }
    },
    resourceReader,
    authorizer: new LocalOwnerRuntimeAuthorizer(),
    oarAdapter: harness.adapter
  });
  try {
    const codex = await runtime.installations.register({
      executablePath: '/opt/codex',
      kind: 'codex'
    });
    const preparation = await runtime.nativeSessions.prepare({
      runtimeId: codex.runtimeId,
      scopeId: SCOPE_ID,
      workspaceDirectory: ws,
      settings: {
        roleRevision: 1,
        scopeId: SCOPE_ID,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5' },
        instructions: [],
        skills: [],
        mcp: names.map((name, index) => ({
          name,
          transport: index === 0 ? ('stdio' as const) : ('http' as const),
          resourceId: ids[index]!,
          revision: 1,
          digest:
            index === 0 ? validatedStdio.digest : validatedHttp.digest,
          enabled: true
        }))
      }
    });
    const preparedResources = preparation.resources ?? [];
    const created = await runtime.nativeSessions.createSession({
      preparationId: preparation.preparationId
    });
    for (const [index, resource] of preparedResources.entries()) {
      for (const observer of observers) {
        observer({
          kind: 'mcp_server_startup',
          server: resource.nativeName,
          status: 'ready',
          sessionId: created.nativeSessionId,
          agentPath: [],
          seq: index + 1,
          receivedAt: new Date().toISOString()
        } as unknown as OarEvent);
      }
    }
    const observed = await runtime.nativeSessions.getPreparationResources(
      preparation.preparationId
    );
    return {
      servers: harness.openedSessions[0]!.options.mcpServers ?? [],
      preparedResources,
      observed
    };
  } finally {
    await runtime.close();
    db.close();
  }
}

describe('UXR1-M3 VER-DEF-02 MCP server key normalization', () => {
  it('keeps safe names verbatim, maps invalid names, and reports the delivered native keys', async () => {
    const { servers, preparedResources, observed } = await prepareWithNames([
      'docs-http',
      'D3 stdio probe',
      '代码搜索服务',
      'D3 stdio probe 2'
    ]);
    const names = servers.map((server) => server.name);
    expect(names[0]).toBe('docs-http');
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(4);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    expect(names[1]).toMatch(/^mcp_.+_[0-9a-f]{8}$/);
    expect(names[2]).toMatch(/^mcp_server_[0-9a-f]{8}$/);
    expect(names[3]).toMatch(/^mcp_.+_[0-9a-f]{8}$/);
    expect(names[1]).not.toBe(names[3]);
    expect(preparedResources.map((resource) => resource.nativeName)).toEqual(names);
    expect(observed.resources.map((resource) => resource.nativeName)).toEqual(names);
    expect(observed.status).toBe('ready');
    expect(observed.resources.every((resource) => resource.observed)).toBe(true);
    expect(
      names.every((name) => name !== 'workbench-skills')
    ).toBe(true);
  });

  it('still rejects reserved MCP names before opening a native session', async () => {
    await expect(prepareWithNames(['__proto__'])).rejects.toMatchObject({
      reasonCode: 'mcp_server_name_invalid'
    });
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/index.js';

const openApps: WorkbenchApp[] = [];
const tempDirs: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function writeSkill(root: string, name: string, description: string): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'SKILL.md'),
    ['---', `name: ${name}`, `description: "${description}"`, '---', '', '# body'].join('\n')
  );
  return directory;
}

function injectJson(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
) {
  return workbench.app.inject({
    method,
    url,
    headers: {
      host: '127.0.0.1:4519',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

async function app(hostSkillDirectories: readonly string[]): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory('workbench-ncs-m1-data-'),
    hostSkillDirectories,
    catalogSecretStore: {
      putNew: async () => undefined,
      replaceOwned: async () => undefined,
      read: async () => 'synthetic-secret',
      deleteOwned: async () => undefined
    }
  });
  openApps.push(workbench);
  return workbench;
}

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('NCS-M1 host skill import expansion', () => {
  it('imports 120 host skills in one request and reports exact counts', async () => {
    const root = temporaryDirectory('workbench-ncs-m1-host-');
    for (let index = 0; index < 120; index += 1) {
      writeSkill(root, `bulk-skill-${String(index).padStart(3, '0')}`, `Bulk ${index}`);
    }
    const workbench = await app([root]);
    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    expect(discovered.statusCode).toBe(200);
    const list = discovered.json().data as Array<Record<string, unknown>>;
    expect(list).toHaveLength(120);
    const keys = list.map((item) => item.key as string);

    const imported = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys
    });
    expect(imported.statusCode).toBe(200);
    const data = imported.json().data as {
      imported: Array<{ resourceId: string; revision: number }>;
      counts: { created: number; updated: number; upToDate: number };
      role?: unknown;
    };
    expect(data.imported).toHaveLength(120);
    expect(data.counts).toEqual({ created: 120, updated: 0, upToDate: 0 });
    expect(data).not.toHaveProperty('role');

    const idempotent = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys
    });
    expect(idempotent.statusCode).toBe(200);
    expect(idempotent.json().data.counts).toEqual({
      created: 0,
      updated: 0,
      upToDate: 120
    });
  });

  it('rejects more than 500 keys while accepting 500', async () => {
    const root = temporaryDirectory('workbench-ncs-m1-limit-');
    const workbench = await app([root]);
    const tooMany = Array.from({ length: 501 }, (_, index) => `key-${index}`);
    const rejected = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: tooMany
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().message).toContain('1-500');
  });

  it('advances every mounted non-archived role to the new revision unless disabled', async () => {
    const root = temporaryDirectory('workbench-ncs-m1-sync-');
    const skillDir = writeSkill(root, 'synced-skill', 'Initial body');
    const otherDir = writeSkill(root, 'other-skill', 'Other');
    const workbench = await app([root]);
    const discovered = await injectJson(workbench, 'GET', '/api/skills/host-discovered');
    const list = discovered.json().data as Array<Record<string, unknown>>;
    const synced = list.find((item) => item.name === 'synced-skill')!;
    const other = list.find((item) => item.name === 'other-skill')!;
    const first = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [synced.key, other.key]
    });
    expect(first.statusCode).toBe(200);
    const imported = first.json().data.imported as Array<{
      resourceId: string;
      revision: number;
      name: string;
    }>;
    const syncedResource = imported.find((item) => item.name === 'synced-skill')!;

    const role = await workbench.modules.catalog.service.createRole({
      name: 'mounted agent',
      resources: [
        { resourceId: syncedResource.resourceId, revision: syncedResource.revision }
      ]
    });

    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: synced-skill', 'description: "Initial body"', '---', '', '# changed'].join(
        '\n'
      )
    );
    const updated = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [synced.key]
    });
    expect(updated.statusCode).toBe(200);
    const updatedData = updated.json().data as {
      imported: Array<{ resourceId: string; revision: number }>;
      counts: { created: number; updated: number; upToDate: number };
    };
    expect(updatedData.counts).toEqual({ created: 0, updated: 1, upToDate: 0 });
    const newRevision = updatedData.imported[0]!.revision;
    expect(newRevision).toBe(syncedResource.revision + 1);
    const mounted = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
    expect(mounted.resources).toEqual([
      { resourceId: syncedResource.resourceId, revision: newRevision }
    ]);
    expect(mounted.revision).toBe(role.revision + 1);

    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: synced-skill', 'description: "Initial body"', '---', '', '# again'].join(
        '\n'
      )
    );
    const pinned = await injectJson(workbench, 'POST', '/api/skills/import-host', {
      keys: [synced.key],
      syncMountedRoles: false
    });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.json().data.counts.updated).toBe(1);
    const stillPinned = await workbench.modules.catalog.service.getRole({
      roleId: role.roleId
    });
    expect(stillPinned.resources).toEqual([
      { resourceId: syncedResource.resourceId, revision: newRevision }
    ]);
  });
});

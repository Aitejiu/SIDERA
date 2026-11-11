import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { ServiceLockError } from '../src/storage/lock.js';

const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-app-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const app of openApps.splice(0)) {
    await app.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('workbench app', () => {
  it('serves an honest health response and releases its lock', async () => {
    const dataDir = temporaryDirectory();
    const workbench = await createWorkbenchApp({ dataDir });
    openApps.push(workbench);

    const response = await workbench.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('agent-workbench');
    expect(body.contractVersion).toBe('workbench.v1');
    expect(body.database).toEqual({ ok: true, schemaVersion: 1 });
    expect(body.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'runtime', status: 'not_implemented' }),
        expect.objectContaining({ id: 'catalog', status: 'not_implemented' }),
        expect.objectContaining({ id: 'chat', status: 'not_implemented' })
      ])
    );
    expect(existsSync(path.join(dataDir, 'workbench.lock'))).toBe(true);

    await workbench.close();
    openApps.splice(openApps.indexOf(workbench), 1);
    expect(existsSync(path.join(dataDir, 'workbench.lock'))).toBe(false);
  });

  it('refuses a second server on the same data directory', async () => {
    const dataDir = temporaryDirectory();
    const first = await createWorkbenchApp({ dataDir });
    openApps.push(first);

    await expect(createWorkbenchApp({ dataDir })).rejects.toBeInstanceOf(ServiceLockError);
  });

  it('returns JSON 404 for unknown API routes', async () => {
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory() });
    openApps.push(workbench);

    const response = await workbench.app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'not_found' });
  });
});

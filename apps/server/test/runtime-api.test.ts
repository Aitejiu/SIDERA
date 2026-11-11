import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

const temporaryDirectories: string[] = [];
const openApps: WorkbenchApp[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-runtime-api-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function app(): Promise<WorkbenchApp> {
  const workbench = await createWorkbenchApp({
    dataDir: temporaryDirectory(),
    runtimeProbeVersion: async () => 'v2.2.7'
  });
  openApps.push(workbench);
  return workbench;
}

function inject(
  workbench: WorkbenchApp,
  method: 'GET' | 'POST',
  url: string,
  payload?: unknown
) {
  const headers: Record<string, string> = { host: '127.0.0.1' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

afterEach(async () => {
  for (const workbench of openApps.splice(0)) await workbench.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W04A runtime installation API', () => {
  it('registers and lists an explicit local installation without spawning a server', async () => {
    const workbench = await app();
    const register = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/tmp/opencode'
    });
    expect(register.statusCode).toBe(201);
    const installation = register.json().data;
    expect(installation).toMatchObject({
      kind: 'opencode',
      executablePath: '/tmp/opencode',
      version: 'v2.2.7'
    });
    expect(installation.capabilities.execution).toMatchObject({
      status: 'unconfirmed'
    });

    const list = await inject(workbench, 'GET', '/api/runtimes');
    expect(list.statusCode).toBe(200);
    expect(list.json().data).toHaveLength(1);

    const describe = await inject(workbench, 'GET', `/api/runtimes/${installation.runtimeId}`);
    expect(describe.statusCode).toBe(200);
    expect(describe.json().data.runtimeId).toBe(installation.runtimeId);

    const duplicate = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/tmp/opencode'
    });
    expect(duplicate.statusCode).toBe(201);
    expect(duplicate.json().data.runtimeId).toBe(installation.runtimeId);
  });

  it('rejects relative paths and unknown fields', async () => {
    const workbench = await app();
    const relative = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: 'opencode'
    });
    expect(relative.statusCode).toBe(400);

    const unknown = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/tmp/opencode',
      surprise: true
    });
    expect(unknown.statusCode).toBe(400);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { createWorkbenchModules } from '../src/composition.js';
import { RuntimeModuleError } from '@workbench/runtime';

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
  it('exposes preparation resource status through a thin authorized GET', async () => {
    const base = createWorkbenchModules();
    const preparationId = '11111111-1111-4111-8111-111111111111';
    const modules = {
      ...base,
      runtime: {
        ...base.runtime,
        nativeSessions: {
          ...base.runtime.nativeSessions,
          async getPreparationResources(id: string) {
            return {
              preparationId: id,
              runtimeId: '22222222-2222-4222-8222-222222222222',
              scopeId: '33333333-3333-4333-8333-333333333333',
              snapshotHash: 'snapshot',
              status: 'ready' as const,
              verified: true,
              observedAt: '2026-11-18T00:00:00.000Z',
              resources: []
            };
          }
        }
      }
    };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules
    });
    openApps.push(workbench);
    const response = await inject(
      workbench,
      'GET',
      `/api/preparations/${preparationId}/resources`
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      preparationId,
      status: 'ready',
      resources: []
    });

    const missingModules = {
      ...base,
      runtime: {
        ...base.runtime,
        nativeSessions: {
          ...base.runtime.nativeSessions,
          async getPreparationResources(): Promise<never> {
            throw new RuntimeModuleError(
              'runtime_not_found',
              'The preparation was not found.',
              'preparation_not_found'
            );
          }
        }
      }
    };
    const missing = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules: missingModules
    });
    openApps.push(missing);
    const notFound = await inject(
      missing,
      'GET',
      '/api/preparations/44444444-4444-4444-8444-444444444444/resources'
    );
    expect(notFound.statusCode).toBe(404);
  });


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

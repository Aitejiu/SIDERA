import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { createWorkbenchModules } from '../src/composition.js';
import {
  OarNativeStatusService,
  RuntimeModuleError,
  RuntimeStore,
  runtimeMigrations,
  type RuntimeDatabase
} from '@workbench/runtime';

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
  it('exposes bounded native account status through the selected runtime route', async () => {
    const base = createWorkbenchModules();
    const inspect = vi.fn(async ({ runtimeId, providerId }) => ({
      runtimeId,
      executablePath: '/opt/opencode',
      executableVersion: 'v2.3.2',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }],
      ...(providerId === undefined
        ? {}
        : {
            auth: {
              providerId,
              status: 'present' as const,
              reasonCode: 'multiple_native_connections',
              connectionCount: 2
            }
          })
    }));
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const modules = {
      ...base,
      runtime: { ...base.runtime, nativeStatus: { inspect } }
    };
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory(), modules });
    openApps.push(workbench);
    const response = await inject(
      workbench,
      'GET',
      `/api/runtimes/${runtimeId}/auth-status?providerId=opencode-go`
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().data.auth).toMatchObject({
      status: 'present',
      connectionCount: 2
    });
    expect(inspect).toHaveBeenCalledWith({ runtimeId, providerId: 'opencode-go' });
    expect(JSON.stringify(response.json())).not.toContain('secret');
  });

  it('offers an explicit host login action only for an absent/invalid supported account', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const login = {
      executablePath: '/opt/codex',
      argv: ['login'],
      display: "'/opt/codex' login"
    };
    const plan = {
      runtimeId,
      providerId: 'openai',
      executablePath: '/opt/codex',
      argv: ['login'],
      env: { CODEX_HOME: '/tmp/codex home' },
      cwd: '/tmp',
      display: "'/opt/codex' login"
    };
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/codex',
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol' }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login
    }));
    const planLogin = vi.fn(async () => plan);
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const launcher = {
      available: true,
      label: '打开官方登录（前台终端）',
      active: false,
      open,
      takeSigintWhileActive: () => false,
      cancelActive: () => false,
      close: async () => undefined
    };
    const modules = {
      ...base,
      runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } }
    };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: launcher
    });
    openApps.push(workbench);
    const statusResponse = await inject(
      workbench,
      'GET',
      `/api/runtimes/${runtimeId}/auth-status?providerId=openai`
    );
    expect(statusResponse.json().data.loginAction).toEqual({
      available: true,
      label: '打开官方登录（前台终端）'
    });
    const opened = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'openai'
    });
    expect(opened.statusCode).toBe(200);
    expect(opened.json().data).toMatchObject({
      status: 'opened',
      runtimeId,
      providerId: 'openai',
      display: "'/opt/codex' login"
    });
    expect(open).toHaveBeenCalledWith(plan);
    expect(JSON.stringify(opened.json())).not.toContain('/tmp/codex home');
    const unsupported = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'openai',
      executablePath: '/evil'
    });
    expect(unsupported.statusCode).toBe(400);
  });

  it('keeps the embedded app default unable to occupy the host TTY', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/codex',
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol' }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login: { executablePath: '/opt/codex', argv: ['login'], display: "'/opt/codex' login" }
    }));
    const planLogin = vi.fn(async () => ({
      runtimeId,
      providerId: 'openai',
      executablePath: '/opt/codex',
      argv: ['login'],
      env: { CODEX_HOME: '/tmp/codex' },
      cwd: '/tmp',
      display: "'/opt/codex' login"
    }));
    const modules = {
      ...base,
      runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } }
    };
    const workbench = await createWorkbenchApp({ dataDir: temporaryDirectory(), modules });
    openApps.push(workbench);
    const statusResponse = await inject(
      workbench,
      'GET',
      `/api/runtimes/${runtimeId}/auth-status?providerId=openai`
    );
    expect(statusResponse.json().data.loginAction).toMatchObject({
      available: false,
      reasonCode: 'interactive_host_unavailable'
    });
    const post = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, { providerId: 'openai' });
    expect(post.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'interactive_host_unavailable',
      display: "'/opt/codex' login"
    });
  });

  it('does not launch login for a present, unknown, or headless account', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const login = { executablePath: '/opt/opencode', argv: ['auth', 'login'], display: "'/opt/opencode' auth login" };
    let authStatus: 'present' | 'unknown' | 'absent' = 'present';
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/opencode',
      executableVersion: 'v2.3.2',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'opencode-go', modelId: 'model' }],
      auth: { providerId: providerId ?? 'opencode-go', status: authStatus, reasonCode: 'fixture' },
      login
    }));
    const planLogin = vi.fn(async () => ({
      runtimeId,
      providerId: 'opencode-go',
      executablePath: '/opt/opencode',
      argv: ['auth', 'login'],
      env: {},
      cwd: '/tmp',
      display: login.display
    }));
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const modules = {
      ...base,
      runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } }
    };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: false,
        label: '复制官方登录命令',
        active: false,
        open,
        takeSigintWhileActive: () => false,
      cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const present = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'opencode-go'
    });
    expect(present.json().data.status).toBe('not_needed');
    authStatus = 'unknown';
    const unknown = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'opencode-go'
    });
    expect(unknown.json().data).toMatchObject({
      status: 'unsupported',
      reasonCode: 'fixture'
    });
    authStatus = 'absent';
    const headless = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'opencode-go'
    });
    expect(headless.json().data).toMatchObject({
      status: 'unavailable',
      reasonCode: 'interactive_host_unavailable',
      display: login.display
    });
    expect(planLogin).toHaveBeenCalledWith({ runtimeId, providerId: 'opencode-go' });
    expect(open).not.toHaveBeenCalled();
  });

  it('separates status read permission from native login launch permission', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/codex',
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol' }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login: { executablePath: '/opt/codex', argv: ['login'], display: "'/opt/codex' login" }
    }));
    const planLogin = vi.fn(async () => {
      throw new RuntimeModuleError('runtime_unavailable', 'Launch is not authorized.', 'native_login_forbidden');
    });
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const modules = {
      ...base,
      runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } }
    };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: true,
        label: '打开官方登录（前台终端）',
        active: false,
        open,
        takeSigintWhileActive: () => false,
        cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const status = await inject(
      workbench,
      'GET',
      `/api/runtimes/${runtimeId}/auth-status?providerId=openai`
    );
    expect(status.statusCode).toBe(200);
    expect(status.json().data.loginAction).toMatchObject({
      available: false,
      reasonCode: 'native_login_forbidden'
    });
    const denied = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'openai'
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('native_login_forbidden');
    expect(open).not.toHaveBeenCalled();
  });

  it('lets a supported missing native store enter the scoped login action', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/opencode',
      executableVersion: 'v2.3.2',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'missing' as const, reasonCode: 'native_store_missing' },
      models: [],
      auth: { providerId: providerId ?? 'opencode', status: 'unknown' as const, reasonCode: 'native_store_unavailable' },
      login: { executablePath: '/opt/opencode', argv: ['auth', 'login'], display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login" }
    }));
    const planLogin = vi.fn(async () => ({
      runtimeId,
      providerId: 'opencode-go',
      executablePath: '/opt/opencode',
      argv: ['auth', 'login'],
      env: { XDG_DATA_HOME: '/tmp/native' },
      cwd: '/tmp',
      display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login"
    }));
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const modules = { ...base, runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } } };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: true,
        label: '打开官方登录（前台终端）',
        active: false,
        open,
        takeSigintWhileActive: () => false,
        cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const response = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'opencode-go'
    });
    expect(response.json().data).toMatchObject({
      status: 'opened',
      display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login"
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('rejects a login plan whose provider does not match the requested provider', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/codex',
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol' }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login: { executablePath: '/opt/codex', argv: ['login'], display: "'/opt/codex' login" }
    }));
    const planLogin = vi.fn(async () => ({
      runtimeId,
      providerId: 'other-provider',
      executablePath: '/opt/codex',
      argv: ['login'],
      display: "'/opt/codex' login"
    }));
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const modules = { ...base, runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } } };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: true,
        label: '打开官方登录（前台终端）',
        active: false,
        open,
        takeSigintWhileActive: () => false,
        cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const response = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'openai'
    });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toBe('native_login_plan_mismatch');
    expect(open).not.toHaveBeenCalled();
  });

  it('turns a real adapter native.login policy denial into GET copy and POST 403', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    runtimeStore.createInstallation({
      runtimeId,
      kind: 'codex',
      executablePath: '/opt/codex',
      version: 'v0.170.0',
      capabilities: {},
      registeredAt: '2026-11-21T00:00:00.000Z'
    });
    const policy = {
      authorize(action: string) {
        if (action !== 'native.status') throw new Error('host policy denied login');
      }
    };
    const service = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: temporaryDirectory(),
      authorizer: policy as never,
      codexHomeDirectory: temporaryDirectory(),
      codexEnvironment: { HOME: temporaryDirectory() }
    });
    const base = createWorkbenchModules();
    const inspect = vi.fn(async ({ runtimeId: id, providerId }) => ({
      runtimeId: id,
      executablePath: '/opt/codex',
      executableVersion: 'v0.170.0',
      checkedAt: '2026-11-21T00:00:00.000Z',
      models: [{ providerId: 'openai', modelId: 'gpt-6.2-sol' }],
      auth: { providerId: providerId ?? 'openai', status: 'absent' as const, reasonCode: 'no_native_account' },
      login: { executablePath: '/opt/codex', argv: ['login'], display: "'/opt/codex' login" }
    }));
    const modules = {
      ...base,
      runtime: {
        ...base.runtime,
        nativeStatus: { inspect, planLogin: service.planLogin.bind(service) }
      }
    };
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: false,
        label: '复制官方登录命令',
        active: false,
        open,
        takeSigintWhileActive: () => false,
        cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const status = await inject(
      workbench,
      'GET',
      `/api/runtimes/${runtimeId}/auth-status?providerId=openai`
    );
    expect(status.statusCode).toBe(200);
    expect(status.json().data.loginAction).toMatchObject({
      available: false,
      reasonCode: 'native_login_forbidden'
    });
    const denied = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {
      providerId: 'openai'
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toBe('native_login_forbidden');
    expect(open).not.toHaveBeenCalled();
    db.close();
  });

  it('offers and opens the supported missing-store login when no provider was requested', async () => {
    const base = createWorkbenchModules();
    const runtimeId = '11111111-1111-4111-8111-111111111111';
    const inspect = vi.fn(async ({ runtimeId: id }) => ({
      runtimeId: id,
      executablePath: '/opt/opencode',
      executableVersion: 'v2.3.2',
      checkedAt: '2026-11-21T00:00:00.000Z',
      nativeStore: { status: 'missing' as const, reasonCode: 'native_store_missing' },
      models: [],
      login: {
        executablePath: '/opt/opencode',
        argv: ['auth', 'login'],
        display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login"
      }
    }));
    const planLogin = vi.fn(async ({ runtimeId: id }) => ({
      runtimeId: id,
      executablePath: '/opt/opencode',
      argv: ['auth', 'login'],
      env: { XDG_DATA_HOME: '/tmp/native' },
      cwd: '/tmp',
      display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login"
    }));
    const open = vi.fn(async () => ({ status: 'opened' as const }));
    const modules = { ...base, runtime: { ...base.runtime, nativeStatus: { inspect, planLogin } } };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules,
      runtimeLoginHost: {
        available: true,
        label: '打开官方登录（前台终端）',
        active: false,
        open,
        takeSigintWhileActive: () => false,
        cancelActive: () => false,
        close: async () => undefined
      }
    });
    openApps.push(workbench);
    const status = await inject(workbench, 'GET', `/api/runtimes/${runtimeId}/auth-status`);
    expect(status.statusCode).toBe(200);
    expect(status.json().data.loginAction).toMatchObject({
      available: true,
      label: '打开官方登录（前台终端）'
    });
    expect(status.json().data.auth).toBeUndefined();
    const opened = await inject(workbench, 'POST', `/api/runtimes/${runtimeId}/login`, {});
    expect(opened.statusCode).toBe(200);
    expect(opened.json().data).toMatchObject({
      status: 'opened',
      display: "XDG_DATA_HOME='/tmp/native' '/opt/opencode' auth login"
    });
    expect(planLogin).toHaveBeenCalledWith({ runtimeId });
    expect(open).toHaveBeenCalledTimes(1);
  });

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
      status: 'supported'
    });
    expect(installation.capabilities.approvals).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_noninteractive_permissions'
    });
    expect(installation.brand?.name).toBe('OpenCode');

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

  it('discovers fixtures without registering, then keeps one runtime id across refresh and restart', async () => {
    const fixtureRoot = temporaryDirectory();
    const fixtureBin = path.join(fixtureRoot, 'path with spaces');
    mkdirSync(fixtureBin, { recursive: true });
    const opencode = path.join(fixtureBin, 'opencode');
    const codex = path.join(fixtureBin, 'codex');
    writeFileSync(opencode, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(codex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${fixtureBin}${path.delimiter}${originalPath ?? ''}`;
    let probes = 0;
    try {
      const dataDir = temporaryDirectory();
      const first = await createWorkbenchApp({
        dataDir,
        runtimeProbeVersion: async () => {
          probes += 1;
          return 'v2.2.7';
        }
      });
      openApps.push(first);

      const discovery = await inject(first, 'GET', '/api/runtime-discovery');
      expect(discovery.statusCode).toBe(200);
      const candidates = discovery.json().data.candidates as Array<Record<string, unknown>>;
      const opencodeCandidate = candidates.find(
        (candidate) =>
          candidate.kind === 'opencode' &&
          candidate.executablePath === realpathSync(opencode)
      );
      expect(opencodeCandidate).toMatchObject({
        version: null,
        source: 'path',
        adapter: { status: 'available' }
      });
      expect(opencodeCandidate?.linkedRuntimeId).toBeUndefined();
      expect(
        candidates.find(
          (candidate) => candidate.kind === 'codex' && candidate.executablePath === realpathSync(codex)
        )
      ).toMatchObject({ adapter: { status: 'available' } });
      expect(probes).toBe(0);
      expect((await inject(first, 'GET', '/api/runtimes')).json().data).toEqual([]);
      for (const table of ['runtime_installations', 'runtime_preparations', 'runtime_sessions', 'runtime_processes', 'runtime_executions']) {
        expect(
          (first.database.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
        ).toBe(0);
      }

      const register = await inject(first, 'POST', '/api/runtimes', {
        executablePath: opencode
      });
      expect(register.statusCode).toBe(201);
      const runtimeId = register.json().data.runtimeId as string;
      expect(probes).toBe(1);
      expect((await inject(first, 'GET', '/api/runtimes')).json().data).toHaveLength(1);

      const linked = await inject(first, 'GET', '/api/runtime-discovery');
      expect(
        (linked.json().data.candidates as Array<Record<string, unknown>>).find(
          (candidate) => candidate.executablePath === realpathSync(opencode)
        )
      ).toMatchObject({ linkedRuntimeId: runtimeId });

      const index = openApps.indexOf(first);
      if (index >= 0) openApps.splice(index, 1);
      await first.close();

      const restarted = await createWorkbenchApp({
        dataDir,
        runtimeProbeVersion: async () => 'v2.2.7'
      });
      openApps.push(restarted);
      const list = await inject(restarted, 'GET', '/api/runtimes');
      expect(list.json().data).toHaveLength(1);
      expect(list.json().data[0].runtimeId).toBe(runtimeId);
      const rediscovered = await inject(restarted, 'GET', '/api/runtime-discovery');
      expect(
        (rediscovered.json().data.candidates as Array<Record<string, unknown>>).find(
          (candidate) => candidate.executablePath === realpathSync(opencode)
        )
      ).toMatchObject({ linkedRuntimeId: runtimeId });
    } finally {
      process.env.PATH = originalPath;
    }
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

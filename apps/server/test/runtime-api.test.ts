import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync, { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import workerThreads from 'node:worker_threads';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';
import { createWorkbenchModules } from '../src/composition.js';
import { ForegroundTerminalLoginHost } from '../src/login-host.js';
import { launchWorkbench } from '../src/main.js';
import type { CredentialRef, SecretStore } from '@workbench/catalog';
import {
  LocalOwnerRuntimeAuthorizer,
  NativeHistoricalUsageCache,
  OarNativeStatusService,
  RuntimeModuleError,
  RuntimeStore,
  getOarRuntimeCatalogEntry,
  listOarRuntimeCatalog,
  runtimeMigrations,
  type OarRuntimeAdapter,
  type OarRuntimeKind,
  type RuntimeDatabase,
  type RuntimeDiscoveryService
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
  method: 'GET' | 'POST' | 'PUT',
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

function createFakeOarAdapter(options?: {
  readonly accountUsageByKind?: Partial<Record<OarRuntimeKind, unknown>>;
  readonly authStatusByKind?: Partial<Record<OarRuntimeKind, unknown>>;
  readonly modelsByKind?: Partial<
    Record<
      OarRuntimeKind,
      {
        kind: 'ok';
        models: Array<{
          id: string;
          displayName?: string;
          provider?: { id: string; displayName?: string };
          input?: readonly ('text' | 'image')[];
        }>;
      }
    >
  >;
  readonly startedTurns?: Array<{ kind: OarRuntimeKind; text: string; images?: readonly unknown[] }>;
}): OarRuntimeAdapter {
  const startedTurns = options?.startedTurns ?? [];
  return {
    async probeInstallation(kind, executablePath) {
      const catalog = getOarRuntimeCatalogEntry(kind);
      return {
        kind: 'available',
        via: 'executable',
        command: executablePath,
        version: catalog?.suggestedMinVersion ?? catalog?.minVersion ?? '1.0.0'
      };
    },
    async sessionCapabilities(kind) {
      const imageKinds = new Set<OarRuntimeKind>(['opencode', 'codex', 'claude', 'pi', 'grok', 'factory']);
      return {
        mcpTransports: kind === 'dsh' ? [] : ['stdio', 'http'],
        steer: true,
        images: imageKinds.has(kind)
      };
    },
    async refusedSessionOptions() {
      return {};
    },
    async credentialsOf() {
      return undefined;
    },
    async authStatus(kind) {
      if (options?.authStatusByKind?.[kind] !== undefined) {
        return options.authStatusByKind[kind] as never;
      }
      if (kind === 'dsh') {
        return { kind: 'unknown', reason: 'external_env_credentials' };
      }
      return { kind: 'logged_out', reason: 'not_logged_in' };
    },
    async providers() {
      return [];
    },
    async listModels(kind) {
      if (options?.modelsByKind?.[kind] !== undefined) {
        return options.modelsByKind[kind];
      }
      return { kind: 'ok', models: [{ id: 'default-model', displayName: 'Default Model' }] };
    },
    async accountUsage(kind) {
      if (options?.accountUsageByKind?.[kind] !== undefined) {
        return options.accountUsageByKind[kind] as never;
      }
      return {
        kind: 'available',
        plan: 'Pro',
        rateLimited: false,
        windows: [{ id: '5h', label: '5-hour window', usedRatio: 0.25, durationMs: 18_000_000 }]
      };
    },
    async openSession(kind) {
      const sessionId = randomUUID();
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        const full = {
          seq,
          timestamp: Date.now(),
          sessionId,
          agentPath: [],
          ...event
        };
        for (const listener of listeners) listener(full);
      };
      let currentTotals: Record<string, number> | undefined;
      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: 'gpt-5-codex' }),
        effort: () => ({ value: undefined }),
        usage: () => ({
          value: currentTotals === undefined ? {} : { total: currentTotals }
        }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(input: string, promptOpts?: { inputId?: string; images?: readonly unknown[] }) {
          const inputId = promptOpts?.inputId ?? randomUUID();
          startedTurns.push({ kind, text: input, images: promptOpts?.images });
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            emit({ kind: 'text_delta', text: `ok:${kind}` });
            currentTotals = { input: 100, output: 20, reasoning: 5, cacheRead: 25, cacheWrite: 10 };
            emit({ kind: 'usage', usage: { total: currentTotals } });
            currentTotals = { input: 240, output: 60, reasoning: 15, cacheRead: 120, cacheWrite: 20 };
            emit({ kind: 'usage', usage: { total: currentTotals } });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
          });
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async dispose() {}
      } as never;
    }
  };
}

describe('OAR-3 server integration: 14 CLIs, dynamic images, accountUsage, login, and usage API', () => {
  it('exposes brand, suggestedMinVersion, and all 14 CLI kinds across discovery and registration', async () => {
    const fixtureBin = temporaryDirectory();
    const originalPath = process.env.PATH;
    const expectedPaths = new Map<OarRuntimeKind, string>();
    const catalogEntries = listOarRuntimeCatalog();
    for (const entry of catalogEntries) {
      const binPath = path.join(fixtureBin, entry.primaryCommand);
      writeFileSync(binPath, '#!/bin/sh\necho 1.0.0\n');
      chmodSync(binPath, 0o755);
      expectedPaths.set(entry.kind, binPath);
    }

    process.env.PATH = `${fixtureBin}${path.delimiter}${originalPath ?? ''}`;
    try {
      const adapter = createFakeOarAdapter();
      const workbench = await createWorkbenchApp({
        dataDir: temporaryDirectory(),
        runtimeOarAdapter: adapter
      });
      openApps.push(workbench);

      const discovery = await inject(workbench, 'GET', '/api/runtime-discovery');
      expect(discovery.statusCode).toBe(200);
      const candidates = discovery.json().data.candidates as Array<Record<string, unknown>>;
      for (const entry of catalogEntries) {
        const canonical = realpathSync(expectedPaths.get(entry.kind)!);
        const match = candidates.find(
          (candidate) => candidate.kind === entry.kind && candidate.executablePath === canonical
        );
        expect(match, `expected candidate for ${entry.kind}`).toMatchObject({
          kind: entry.kind,
          version: null,
          adapter: { status: 'available' },
          brand: { name: entry.brand.name },
          ...(entry.suggestedMinVersion === undefined
            ? {}
            : { suggestedMinVersion: entry.suggestedMinVersion })
        });
      }

      // Register all 14 kinds and confirm brand + suggestedMinVersion on /api/runtimes
      for (const entry of catalogEntries) {
        const reg = await inject(workbench, 'POST', '/api/runtimes', {
          executablePath: expectedPaths.get(entry.kind)!,
          kind: entry.kind
        });
        expect(reg.statusCode, `register ${entry.kind}`).toBe(201);
        expect(reg.json().data).toMatchObject({
          kind: entry.kind,
          brand: { name: entry.brand.name },
          ...(entry.suggestedMinVersion === undefined
            ? {}
            : { suggestedMinVersion: entry.suggestedMinVersion })
        });
      }

      const listed = await inject(workbench, 'GET', '/api/runtimes');
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data).toHaveLength(14);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('passes through accountUsage, suppresses loginAction for external-credential dsh, and runs ForegroundTerminalLoginHost with non-secret planLogin env', async () => {
    const adapter = createFakeOarAdapter({
      accountUsageByKind: {
        codex: {
          kind: 'available',
          plan: 'Plus',
          rateLimited: false,
          windows: [
            { id: '5h', label: '5-hour window', usedRatio: 0.42, durationMs: 18_000_000 }
          ]
        }
      },
      authStatusByKind: {
        codex: { kind: 'logged_out', reason: 'not_logged_in' },
        dsh: { kind: 'unknown', reason: 'external_env_managed' }
      }
    });

    const emitter = new EventEmitter();
    const spawnCalls: Array<{ command: string; args: readonly string[]; env: Record<string, string> }> = [];
    const spawnImpl = vi.fn((command: string, args: readonly string[], opts: { env: Record<string, string> }) => {
      spawnCalls.push({ command, args, env: opts.env });
      const child = {
        once: (event: string, listener: (...a: unknown[]) => void) => emitter.once(event, listener),
        on: (event: string, listener: (...a: unknown[]) => void) => emitter.on(event, listener),
        kill: vi.fn()
      };
      setImmediate(() => emitter.emit('spawn'));
      return child;
    });
    const loginHost = new ForegroundTerminalLoginHost({
      interactive: true,
      foregroundCheck: () => true,
      spawnImpl: spawnImpl as never
    });

    const codexHome = path.join(temporaryDirectory(), 'codex-home');
    mkdirSync(codexHome, { recursive: true });
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeOarAdapter: adapter,
      runtimeCodexHomeDirectory: codexHome,
      runtimeEnvironmentOverrides: {
        COPILOT_GITHUB_TOKEN: 'gho_secret_must_never_leak_into_login_env',
        HF_TOKEN: 'hf_secret_must_never_leak'
      },
      runtimeLoginHost: loginHost
    });
    openApps.push(workbench);

    const codexReg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/codex',
      kind: 'codex'
    });
    expect(codexReg.statusCode).toBe(201);
    const codexId = codexReg.json().data.runtimeId as string;

    const dshReg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/dsh',
      kind: 'dsh'
    });
    expect(dshReg.statusCode).toBe(201);
    const dshId = dshReg.json().data.runtimeId as string;

    // Codex auth-status carries accountUsage AND available loginAction
    const codexStatus = await inject(
      workbench,
      'GET',
      `/api/runtimes/${codexId}/auth-status?providerId=openai`
    );
    expect(codexStatus.statusCode).toBe(200);
    expect(codexStatus.json().data.accountUsage).toMatchObject({
      status: 'available',
      plan: 'Plus',
      rateLimited: false,
      windows: [{ id: '5h', label: '5-hour window', usedRatio: 0.42, usedPercent: 42 }]
    });
    expect(codexStatus.json().data.loginAction).toMatchObject({ available: true });

    // Triggering Codex login launches ForegroundTerminalLoginHost with non-secret allowlisted env only
    const codexLogin = await inject(workbench, 'POST', `/api/runtimes/${codexId}/login`, {
      providerId: 'openai'
    });
    expect(codexLogin.statusCode).toBe(200);
    expect(codexLogin.json().data.status).toBe('opened');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.env.CODEX_HOME).toBe(codexHome);
    expect(spawnCalls[0]!.env.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(spawnCalls[0]!.env.HF_TOKEN).toBeUndefined();
    emitter.emit('exit', 0);

    // DSH (external env credentials) has NO native login action and refuses /login without spawning
    const dshStatus = await inject(workbench, 'GET', `/api/runtimes/${dshId}/auth-status`);
    expect(dshStatus.statusCode).toBe(200);
    expect(dshStatus.json().data.login).toBeUndefined();
    expect(dshStatus.json().data.loginAction).toBeUndefined();

    const dshLogin = await inject(workbench, 'POST', `/api/runtimes/${dshId}/login`, {});
    expect(dshLogin.statusCode).toBe(200);
    expect(dshLogin.json().data.status).toBe('unsupported');
    expect(spawnCalls).toHaveLength(1);
  });

  it('dynamically enforces PNG chat image capability from runtime execution constraints and model input metadata', async () => {
    const startedTurns: Array<{ kind: OarRuntimeKind; text: string; images?: readonly unknown[] }> = [];
    const adapter = createFakeOarAdapter({ startedTurns });
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeOarAdapter: adapter
    });
    openApps.push(workbench);

    const png = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('synthetic-png-bytes')
    ]);

    async function trySubmitPngForRuntime(
      kind: OarRuntimeKind,
      providerId: string,
      modelId: string
    ): Promise<number> {
      const reg = await inject(workbench, 'POST', '/api/runtimes', {
        executablePath: `/opt/${kind}`,
        kind
      });
      expect(reg.statusCode).toBe(201);
      const runtimeId = reg.json().data.runtimeId as string;

      const cfgRes = await inject(workbench, 'POST', '/api/runtime-configs', {
        name: `${kind}-cfg`,
        runtimeId,
        authSource: 'native_current',
        model: { providerId, modelId }
      });
      expect(cfgRes.statusCode).toBe(201);
      const runtimeConfigId = cfgRes.json().data.runtimeConfigId as string;

      const roleRes = await inject(workbench, 'POST', '/api/roles', {
        name: `${kind}-role`,
        runtimeConfigId,
        instructions: `${kind} instructions`
      });
      expect(roleRes.statusCode).toBe(201);
      const roleId = roleRes.json().data.roleId as string;

      const chatRes = await inject(workbench, 'POST', '/api/chats', {
        roleId,
        title: `${kind}-chat`
      });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json().data.chatId as string;

      const upload = await workbench.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/attachments`,
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/octet-stream',
          'x-client-upload-id': randomUUID(),
          'x-filename': encodeURIComponent('pixel.png')
        },
        payload: png
      });
      expect(upload.statusCode).toBe(201);
      const attachmentId = upload.json().data.attachmentId as string;

      const submit = await inject(workbench, 'POST', `/api/chats/${chatId}/inputs`, {
        inputId: randomUUID(),
        kind: 'message',
        text: 'describe image',
        attachmentIds: [attachmentId]
      });
      return submit.statusCode;
    }

    // Codex declares images: true (no per-model input array) -> PNG accepted!
    const codexStatus = await trySubmitPngForRuntime('codex', 'openai', 'gpt-5-codex');
    expect(codexStatus).toBe(202);

    // Qwen declares images: false -> PNG rejected before dispatch!
    const qwenStatus = await trySubmitPngForRuntime('qwen', 'qwen', 'qwen3-coder');
    expect(qwenStatus).toBe(400);

    // Wait briefly for Codex turn dispatch and verify only Codex dispatched, never Qwen
    const deadline = Date.now() + 3000;
    while (startedTurns.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(startedTurns.some((t) => t.kind === 'codex')).toBe(true);
    expect(startedTurns.some((t) => t.kind === 'qwen')).toBe(false);

    // Real OarNativeStatusService projection (ZERO mock on nativeStatus.inspect!) for Pi & Claude
    const piAgentDir = path.join(temporaryDirectory(), 'pi-agent');
    mkdirSync(piAgentDir, { recursive: true });
    const piModalityAdapter = createFakeOarAdapter({
      modelsByKind: {
        pi: {
          kind: 'ok',
          models: [
            {
              id: 'openai/vision-model',
              provider: { id: 'openai' },
              displayName: 'Vision Model',
              input: ['text', 'image']
            },
            {
              id: 'openai/text-only',
              provider: { id: 'openai' },
              displayName: 'Text Only',
              input: ['text']
            },
            {
              id: 'openai/unreported-model',
              provider: { id: 'openai' },
              displayName: 'Unreported Model'
            }
          ]
        },
        claude: {
          kind: 'ok',
          models: [
            {
              id: 'claude-text-only',
              provider: { id: 'anthropic' },
              displayName: 'Claude Text Only',
              input: ['text']
            },
            {
              id: 'claude-default',
              provider: { id: 'anthropic' },
              displayName: 'Claude Default'
            }
          ]
        }
      }
    });
    const wbDb = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimePiAgentDirectory: piAgentDir,
      runtimeOarAdapter: piModalityAdapter
    });
    openApps.push(wbDb);
    const piReg = await wbDb.modules.runtime.installations.register({
      executablePath: '/opt/pi',
      kind: 'pi'
    });
    const claudeReg = await wbDb.modules.runtime.installations.register({
      executablePath: '/opt/claude',
      kind: 'claude'
    });
    const piId = piReg.runtimeId;
    const claudeId = claudeReg.runtimeId;

    // Inspect chat capability through real createWorkbenchModules + real OarNativeStatusService
    const piCfg = await wbDb.modules.catalog.service.createRuntimeConfig({
      name: 'pi-cfg',
      runtimeId: piId,
      authSource: 'native_current',
      model: { providerId: 'openai', modelId: 'vision-model' }
    });
    const piVisionRole = await wbDb.modules.catalog.service.createRole({
      name: 'pi-vision',
      runtimeConfigId: piCfg.runtimeConfigId,
      instructions: 'pi vision',
      model: { providerId: 'openai', modelId: 'vision-model' }
    });
    const piTextRole = await wbDb.modules.catalog.service.createRole({
      name: 'pi-text',
      runtimeConfigId: piCfg.runtimeConfigId,
      instructions: 'pi text',
      model: { providerId: 'openai', modelId: 'text-only' }
    });
    const piUnknownRole = await wbDb.modules.catalog.service.createRole({
      name: 'pi-unknown',
      runtimeConfigId: piCfg.runtimeConfigId,
      instructions: 'pi unknown',
      model: { providerId: 'openai', modelId: 'unreported-model' }
    });
    const claudeCfg = await wbDb.modules.catalog.service.createRuntimeConfig({
      name: 'claude-cfg',
      runtimeId: claudeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-text-only' }
    });
    const claudeTextRole = await wbDb.modules.catalog.service.createRole({
      name: 'claude-text',
      runtimeConfigId: claudeCfg.runtimeConfigId,
      instructions: 'claude text'
    });

    async function submitPngViaHttp(
      targetApp: WorkbenchApp,
      roleId: string
    ): Promise<{ status: number; reasonCode?: string }> {
      const chatRes = await inject(targetApp, 'POST', '/api/chats', { roleId, title: 'cap-http' });
      expect(chatRes.statusCode).toBe(201);
      const chatId = chatRes.json().data.chatId as string;
      const upload = await targetApp.app.inject({
        method: 'POST',
        url: `/api/chats/${chatId}/attachments`,
        headers: {
          host: '127.0.0.1',
          'content-type': 'application/octet-stream',
          'x-client-upload-id': randomUUID(),
          'x-filename': encodeURIComponent('pixel.png')
        },
        payload: png
      });
      expect(upload.statusCode).toBe(201);
      const attachmentId = upload.json().data.attachmentId as string;
      const res = await inject(targetApp, 'POST', `/api/chats/${chatId}/inputs`, {
        inputId: randomUUID(),
        kind: 'message',
        text: '',
        attachmentIds: [attachmentId]
      });
      const body = res.json();
      return {
        status: res.statusCode,
        reasonCode: typeof body?.error === 'string' ? body.error : undefined
      };
    }

    expect(await submitPngViaHttp(wbDb, piVisionRole.roleId)).toEqual({
      status: 202,
      reasonCode: undefined
    });
    expect(await submitPngViaHttp(wbDb, piTextRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });
    expect(await submitPngViaHttp(wbDb, piUnknownRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });
    expect(await submitPngViaHttp(wbDb, claudeTextRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });

    // End-to-end production DefaultOarRuntimeAdapter check (NO fake adapter, NO spy!) with synthetic Pi RPC CLI
    // Covers R2-02 same-key conflict: built-in vision key `anthropic/claude-sonnet-4-5` overridden to `['text']`
    // by the selected Pi installation MUST be rejected (400) for PNG uploads, never inheriting static built-in `image`.
    const realPiRoot = temporaryDirectory();
    const realPiAgentDir = path.join(realPiRoot, 'pi-agent');
    mkdirSync(realPiAgentDir, { recursive: true });
    const fakePiBin = path.join(realPiRoot, 'pi');
    writeFileSync(
      fakePiBin,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) { process.stdout.write('1.5.2\\n'); process.exit(0); }
if (args.includes('--help')) { process.stdout.write('pi coding agent --mode rpc\\n'); process.exit(0); }
if (!args.includes('--mode')) { process.exit(0); }
if (process.env.OAR_PI_RPC_DIRECTORY) {
  fs.writeFileSync(
    path.join(process.env.OAR_PI_RPC_DIRECTORY, 'ready'),
    JSON.stringify({ version: '1.5.2', modelRegistered: false })
  );
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'get_state') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_state',
      success: true,
      data: { sessionId: 'fake-pi-session', thinkingLevel: 'off' }
    }) + '\\n');
    return;
  }
  if (msg.type === 'get_available_models') {
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: msg.id,
      command: 'get_available_models',
      success: true,
      data: {
        models: [
          { provider: 'local-gw', id: 'gw-vision', name: 'GW Vision', reasoning: false, input: ['text', 'image'] },
          { provider: 'anthropic', id: 'claude-sonnet-4-5', name: 'Overridden Sonnet Text Only', reasoning: false, input: ['text'] },
          { provider: 'openrouter', id: 'openrouter/auto', name: 'OpenRouter Auto Vision', reasoning: false, input: ['text', 'image'] },
          { provider: 'openrouter', id: 'auto', name: 'OpenRouter Plain Auto Text', reasoning: false, input: ['text'] },
          { provider: 'rpc-only', id: 'rpc-missing', name: 'RPC Missing', reasoning: false }
        ]
      }
    }) + '\\n');
  }
});
`,
      { mode: 0o755 }
    );
    chmodSync(fakePiBin, 0o755);

    const realPiApp = await createWorkbenchApp({
      dataDir: path.join(realPiRoot, 'data'),
      runtimePiAgentDirectory: realPiAgentDir
    });
    openApps.push(realPiApp);
    const realPiReg = await inject(realPiApp, 'POST', '/api/runtimes', {
      executablePath: fakePiBin,
      kind: 'pi'
    });
    expect(realPiReg.statusCode).toBe(201);
    const realPiId = realPiReg.json().data.runtimeId as string;

    const realPiCfg = await realPiApp.modules.catalog.service.createRuntimeConfig({
      name: 'real-pi-cfg',
      runtimeId: realPiId,
      authSource: 'native_current',
      model: { providerId: 'local-gw', modelId: 'gw-vision' }
    });
    const realPiVisionRole = await realPiApp.modules.catalog.service.createRole({
      name: 'real-pi-vision',
      runtimeConfigId: realPiCfg.runtimeConfigId,
      instructions: 'vision',
      model: { providerId: 'local-gw', modelId: 'gw-vision' }
    });
    const realPiOverrideTextRole = await realPiApp.modules.catalog.service.createRole({
      name: 'real-pi-override-text',
      runtimeConfigId: realPiCfg.runtimeConfigId,
      instructions: 'overridden built-in vision key resolved as text-only by selected Pi',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });
    const realPiOpenRouterAutoVisionRole = await realPiApp.modules.catalog.service.createRole({
      name: 'real-pi-openrouter-auto-vision',
      runtimeConfigId: realPiCfg.runtimeConfigId,
      instructions: 'provider-prefixed native id openrouter/auto vision model',
      model: { providerId: 'openrouter', modelId: 'openrouter/auto' }
    });
    const realPiOpenRouterPlainAutoTextRole = await realPiApp.modules.catalog.service.createRole({
      name: 'real-pi-openrouter-plain-auto-text',
      runtimeConfigId: realPiCfg.runtimeConfigId,
      instructions: 'sibling plain auto text-only model under openrouter',
      model: { providerId: 'openrouter', modelId: 'auto' }
    });
    const realPiMissingRole = await realPiApp.modules.catalog.service.createRole({
      name: 'real-pi-missing',
      runtimeConfigId: realPiCfg.runtimeConfigId,
      instructions: 'missing',
      model: { providerId: 'rpc-only', modelId: 'rpc-missing' }
    });

    expect(await submitPngViaHttp(realPiApp, realPiVisionRole.roleId)).toEqual({
      status: 202,
      reasonCode: undefined
    });
    expect(await submitPngViaHttp(realPiApp, realPiOverrideTextRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });
    expect(await submitPngViaHttp(realPiApp, realPiOpenRouterAutoVisionRole.roleId)).toEqual({
      status: 202,
      reasonCode: undefined
    });
    expect(await submitPngViaHttp(realPiApp, realPiOpenRouterPlainAutoTextRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });
    expect(await submitPngViaHttp(realPiApp, realPiMissingRole.roleId)).toEqual({
      status: 400,
      reasonCode: 'attachment_image_unsupported'
    });
  });

  it('serves GET /api/runtimes/:runtimeId/usage?days=7|30|90 with deduplicated tokens, linkedRoles (bound + active + historical), and strict 400/404 validation', async () => {
    const adapter = createFakeOarAdapter();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeOarAdapter: adapter
    });
    openApps.push(workbench);

    const codexReg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/codex',
      kind: 'codex'
    });
    expect(codexReg.statusCode).toBe(201);
    const codexId = codexReg.json().data.runtimeId as string;

    const otherReg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/claude',
      kind: 'claude'
    });
    expect(otherReg.statusCode).toBe(201);
    const claudeId = otherReg.json().data.runtimeId as string;

    const codexCfgRes = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'codex-default',
      runtimeId: codexId,
      authSource: 'native_current',
      model: { providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' }
    });
    expect(codexCfgRes.statusCode).toBe(201);
    const codexConfigId = codexCfgRes.json().data.runtimeConfigId as string;

    const claudeCfgRes = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'claude-default',
      runtimeId: claudeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });
    expect(claudeCfgRes.statusCode).toBe(201);
    const claudeConfigId = claudeCfgRes.json().data.runtimeConfigId as string;

    // Role 1: bound to codex WITH executions
    const roleActiveRes = await inject(workbench, 'POST', '/api/roles', {
      name: 'Alpha Coder',
      runtimeConfigId: codexConfigId,
      instructions: 'alpha'
    });
    expect(roleActiveRes.statusCode).toBe(201);
    const roleActiveId = roleActiveRes.json().data.roleId as string;

    // Role 2: bound to codex with ZERO executions
    const roleIdleRes = await inject(workbench, 'POST', '/api/roles', {
      name: 'Beta Standby',
      runtimeConfigId: codexConfigId,
      instructions: 'beta'
    });
    expect(roleIdleRes.statusCode).toBe(201);
    const roleIdleId = roleIdleRes.json().data.roleId as string;

    // Role 3: currently bound to claude, but had historical execution on codex in window
    const roleMovedRes = await inject(workbench, 'POST', '/api/roles', {
      name: 'Gamma Migrated',
      runtimeConfigId: claudeConfigId,
      instructions: 'gamma'
    });
    expect(roleMovedRes.statusCode).toBe(201);
    const roleMovedId = roleMovedRes.json().data.roleId as string;

    const nowIso = new Date().toISOString();
    const exec1 = randomUUID();
    const exec2 = randomUUID();
    // Seed multi-step progressive usage on exec1 (roleActiveId): ONLY seq 6 (500+100=600) must count!
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'succeeded', ?, ?, 6, 0, ?, ?)`
      )
      .run(
        exec1,
        randomUUID(),
        codexId,
        roleActiveId,
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5' }),
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' }),
        nowIso,
        nowIso
      );
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, ?, 'usage', ?, ?)`
      )
      .run(exec1, 2, nowIso, JSON.stringify({ usage: { tokens: { input: 200, output: 50, reasoning: 20, cacheRead: 80 } } }));
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, ?, 'usage', ?, ?)`
      )
      .run(exec1, 6, nowIso, JSON.stringify({ usage: { tokens: { input: 500, output: 100, reasoning: 40, cacheRead: 250, cacheWrite: 20 } } }));

    // Seed exec2 for rebound role (roleMovedId): 300+100=400 tokens
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'failed', ?, NULL, 2, 0, ?, ?)`
      )
      .run(
        exec2,
        randomUUID(),
        codexId,
        roleMovedId,
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5-mini' }),
        nowIso,
        nowIso
      );
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, ?, 'usage', ?, ?)`
      )
      .run(exec2, 2, nowIso, JSON.stringify({ usage: { tokens: { input: 300, output: 100, cacheRead: 150 } } }));

    // Default days (30)
    const defaultRes = await inject(workbench, 'GET', `/api/runtimes/${codexId}/usage`);
    expect(defaultRes.statusCode).toBe(200);
    const defaultData = defaultRes.json().data;
    expect(defaultData.days).toBe(30);
    expect(defaultData.daily).toHaveLength(30);
    expect(defaultData.totals).toEqual({
      executions: 2,
      succeeded: 1,
      failed: 1,
      interrupted: 0,
      running: 0,
      successRate: 0.5,
      inputTokens: 800,
      outputTokens: 200,
      reasoningTokens: 40,
      cacheReadTokens: 400,
      cacheWriteTokens: 20,
      totalTokens: 1000,
      cacheHitRate: 0.5
    });
    expect(defaultData.byModel).toEqual([
      {
        providerId: 'openai',
        modelId: 'gpt-5-codex',
        variant: 'high',
        executions: 1,
        inputTokens: 500,
        outputTokens: 100,
        reasoningTokens: 40,
        cacheReadTokens: 250,
        cacheWriteTokens: 20,
        totalTokens: 600
      },
      {
        providerId: 'openai',
        modelId: 'gpt-5-mini',
        executions: 1,
        inputTokens: 300,
        outputTokens: 100,
        reasoningTokens: 0,
        cacheReadTokens: 150,
        cacheWriteTokens: 0,
        totalTokens: 400
      }
    ]);
    expect(defaultData.linkedRoles).toEqual([
      {
        roleId: roleActiveId,
        name: 'Alpha Coder',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' },
        executions: 1,
        activeExecutions: 0,
        totalTokens: 600,
        tokenShare: 0.6,
        lastUsedAt: nowIso
      },
      {
        roleId: roleMovedId,
        name: 'Gamma Migrated',
        boundToRuntime: false,
        authSource: 'native_current',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        executions: 1,
        activeExecutions: 0,
        totalTokens: 400,
        tokenShare: 0.4,
        lastUsedAt: nowIso
      },
      {
        roleId: roleIdleId,
        name: 'Beta Standby',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5-codex', variant: 'high' },
        executions: 0,
        activeExecutions: 0,
        totalTokens: 0,
        tokenShare: 0
      }
    ]);

    // Explicit days=7 and days=90
    const res7 = await inject(workbench, 'GET', `/api/runtimes/${codexId}/usage?days=7`);
    expect(res7.statusCode).toBe(200);
    expect(res7.json().data.daily).toHaveLength(7);

    const res90 = await inject(workbench, 'GET', `/api/runtimes/${codexId}/usage?days=90`);
    expect(res90.statusCode).toBe(200);
    expect(res90.json().data.daily).toHaveLength(90);

    // Invalid query params & bad UUID -> 400
    for (const badUrl of [
      `/api/runtimes/${codexId}/usage?days=0`,
      `/api/runtimes/${codexId}/usage?days=-5`,
      `/api/runtimes/${codexId}/usage?days=15`,
      `/api/runtimes/${codexId}/usage?days=abc`,
      `/api/runtimes/${codexId}/usage?days=7&days=30`,
      `/api/runtimes/${codexId}/usage?days=7&extra=1`,
      `/api/runtimes/not-a-uuid/usage?days=7`
    ]) {
      const bad = await inject(workbench, 'GET', badUrl);
      expect(bad.statusCode, `expected 400 for ${badUrl}`).toBe(400);
    }

    // Unregistered UUID -> 404
    const missing = await inject(workbench, 'GET', `/api/runtimes/${randomUUID()}/usage?days=7`);
    expect(missing.statusCode).toBe(404);
  });

  it('R1-03: reports pre-window active execution claim accurately in both byScope and linkedRoles with zero window totals', async () => {
    const adapter = createFakeOarAdapter();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeOarAdapter: adapter
    });
    openApps.push(workbench);

    const reg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/codex',
      kind: 'codex'
    });
    expect(reg.statusCode).toBe(201);
    const runtimeId = reg.json().data.runtimeId as string;

    const cfgRes = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'codex-long-run',
      runtimeId,
      authSource: 'native_current',
      model: { providerId: 'openai', modelId: 'gpt-5-codex' }
    });
    expect(cfgRes.statusCode).toBe(201);
    const runtimeConfigId = cfgRes.json().data.runtimeConfigId as string;

    const roleRes = await inject(workbench, 'POST', '/api/roles', {
      name: 'Long Runner',
      runtimeConfigId,
      instructions: 'long run'
    });
    expect(roleRes.statusCode).toBe(201);
    const roleId = roleRes.json().data.roleId as string;

    // Seed a single execution started 10 days ago that STILL holds claim_active = 1
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const recentlyUpdated = new Date(Date.now() - 60_000).toISOString();
    const execId = randomUUID();
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', ?, NULL, 1, 1, ?, ?)`
      )
      .run(
        execId,
        randomUUID(),
        runtimeId,
        roleId,
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5-codex' }),
        tenDaysAgo,
        recentlyUpdated
      );
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, 1, 'usage', ?, ?)`
      )
      .run(execId, tenDaysAgo, JSON.stringify({ usage: { tokens: { input: 5000, output: 1000 } } }));

    const res = await inject(workbench, 'GET', `/api/runtimes/${runtimeId}/usage?days=7`);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.totals.executions).toBe(0);
    expect(data.totals.totalTokens).toBe(0);
    expect(data.activeExecutions).toBe(1);
    expect(data.byScope).toEqual([
      {
        scopeId: roleId,
        executions: 0,
        activeExecutions: 1,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        lastUsedAt: recentlyUpdated
      }
    ]);
    expect(data.linkedRoles).toEqual([
      {
        roleId,
        name: 'Long Runner',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5-codex' },
        executions: 0,
        activeExecutions: 1,
        totalTokens: 0,
        tokenShare: null,
        lastUsedAt: recentlyUpdated
      }
    ]);
  });

  it('R2-04: serves GET /api/runtimes/:runtimeId/usage accurately when stored rows use +08:00 offset timestamps', async () => {
    const adapter = createFakeOarAdapter();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeOarAdapter: adapter
    });
    openApps.push(workbench);

    const reg = await inject(workbench, 'POST', '/api/runtimes', {
      executablePath: '/opt/codex',
      kind: 'codex'
    });
    expect(reg.statusCode).toBe(201);
    const runtimeId = reg.json().data.runtimeId as string;

    const cfgRes = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'codex-offset',
      runtimeId,
      authSource: 'native_current',
      model: { providerId: 'openai', modelId: 'gpt-5-codex' }
    });
    const roleRes = await inject(workbench, 'POST', '/api/roles', {
      name: 'Offset Clock Role',
      runtimeConfigId: cfgRes.json().data.runtimeConfigId as string,
      instructions: 'offset clock test'
    });
    const roleId = roleRes.json().data.roleId as string;

    // Create a timestamp 1 hour ago formatted as explicit +08:00 (lexicographically ahead of UTC now!)
    const oneHourAgoMs = Date.now() - 3_600_000;
    const plus8 = new Date(oneHourAgoMs + 8 * 3_600_000);
    const pad = (n: number, w = 2) => String(n).padStart(w, '0');
    const offsetIso =
      `${pad(plus8.getUTCFullYear(), 4)}-${pad(plus8.getUTCMonth() + 1)}-${pad(plus8.getUTCDate())}` +
      `T${pad(plus8.getUTCHours())}:${pad(plus8.getUTCMinutes())}:${pad(plus8.getUTCSeconds())}+08:00`;
    const expectedUtcIso = new Date(Math.floor(oneHourAgoMs / 1000) * 1000).toISOString();

    const execId = randomUUID();
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'succeeded', ?, NULL, 1, 0, ?, ?)`
      )
      .run(
        execId,
        randomUUID(),
        runtimeId,
        roleId,
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5-codex' }),
        offsetIso,
        offsetIso
      );
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, 1, 'usage', ?, ?)`
      )
      .run(execId, offsetIso, JSON.stringify({ usage: { tokens: { input: 420, output: 80 } } }));

    const res = await inject(workbench, 'GET', `/api/runtimes/${runtimeId}/usage?days=7`);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.totals.executions).toBe(1);
    expect(data.totals.totalTokens).toBe(500);
    expect(data.lastActiveAt).toBe(expectedUtcIso);
    expect(data.linkedRoles).toEqual([
      {
        roleId,
        name: 'Offset Clock Role',
        boundToRuntime: true,
        authSource: 'native_current',
        model: { providerId: 'openai', modelId: 'gpt-5-codex' },
        executions: 1,
        activeExecutions: 0,
        totalTokens: 500,
        tokenShare: 1,
        lastUsedAt: expectedUtcIso
      }
    ]);
  });

  it('RUX-1: serves POST /api/runtimes/sync, PUT /api/runtimes/preferences/:kind, GET /api/runtimes with preferences, and GET /api/runtimes/kinds/:kind/usage with native history', async () => {
    const homeDir = temporaryDirectory();
    const opencodeDir = path.join(homeDir, '.local', 'share', 'opencode');
    mkdirSync(opencodeDir, { recursive: true });
    const nowMs = Date.now();
    const ocDb = new DatabaseSync(path.join(opencodeDir, 'opencode.db'));
    ocDb.exec(`
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    ocDb
      .prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        'msg_native_1',
        'ses_native_terminal',
        nowMs - 10_000,
        nowMs - 10_000,
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          tokens: { total: 700, input: 100, output: 200, cache: { read: 400, write: 0 } }
        })
      );
    ocDb.close();

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates: [
            {
              kind: 'opencode',
              executablePath: '/opt/homebrew/bin/opencode',
              observedPath: '/opt/homebrew/bin/opencode',
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'opencode_adapter' }
            },
            {
              kind: 'opencode',
              executablePath: '/Users/dev/.opencode/bin/opencode',
              observedPath: '/Users/dev/.opencode/bin/opencode',
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'opencode_adapter' }
            },
            {
              kind: 'claude',
              executablePath: '/opt/broken/claude',
              observedPath: '/opt/broken/claude',
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'claude_adapter' }
            }
          ]
        };
      }
    };

    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      runtimeDiscovery: discovery,
      runtimeProbeVersion: async (execPath) => {
        if (execPath === '/opt/broken/claude') throw new Error('broken binary');
        if (execPath.includes('homebrew')) return 'v2.3.2';
        return 'v2.2.7';
      },
      runtimeNativeHistoricalUsage: {
        enabled: true,
        homeDir,
        env: {}
      }
    });
    openApps.push(workbench);

    // POST /api/runtimes/sync converges healthy installs and reports broken candidate in warnings
    const syncRes = await inject(workbench, 'POST', '/api/runtimes/sync', {});
    expect(syncRes.statusCode).toBe(200);
    const syncData = syncRes.json().data;
    expect(syncData.discoveryStatus).toBe('complete');
    expect(syncData.installations).toHaveLength(2);
    expect(syncData.preferences).toEqual({});
    expect(syncData.warnings).toHaveLength(1);
    expect(syncData.warnings[0]).toMatchObject({
      kind: 'claude',
      executablePath: '/opt/broken/claude'
    });
    expect(typeof syncData.syncedAt).toBe('string');

    // Reject unknown fields on POST /api/runtimes/sync
    const badSync = await inject(workbench, 'POST', '/api/runtimes/sync', { extra: true });
    expect(badSync.statusCode).toBe(400);

    const ocOld = (syncData.installations as Array<{ runtimeId: string; version: string }>).find(
      (item) => item.version === 'v2.2.7'
    )!;
    const ocNew = (syncData.installations as Array<{ runtimeId: string; version: string }>).find(
      (item) => item.version === 'v2.3.2'
    )!;

    // PUT /api/runtimes/preferences/:kind persists preferred runtime and rejects invalid payloads
    const prefBadExtra = await inject(workbench, 'PUT', '/api/runtimes/preferences/opencode', {
      runtimeId: ocOld.runtimeId,
      extra: 1
    });
    expect(prefBadExtra.statusCode).toBe(400);
    const prefMissing = await inject(workbench, 'PUT', '/api/runtimes/preferences/opencode', {
      runtimeId: randomUUID()
    });
    expect(prefMissing.statusCode).toBe(404);

    const prefSet = await inject(workbench, 'PUT', '/api/runtimes/preferences/opencode', {
      runtimeId: ocOld.runtimeId
    });
    expect(prefSet.statusCode).toBe(200);
    expect(prefSet.json().data).toEqual({ kind: 'opencode', runtimeId: ocOld.runtimeId });

    // GET /api/runtimes preserves .data array and includes preferences map
    const listRes = await inject(workbench, 'GET', '/api/runtimes');
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data).toHaveLength(2);
    expect(listRes.json().preferences).toEqual({ opencode: ocOld.runtimeId });

    // Bind roles to BOTH OpenCode installs and seed workbench execution on ocNew
    const cfg1 = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'oc-new-cfg',
      runtimeId: ocNew.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
    });
    const cfg2 = await inject(workbench, 'POST', '/api/runtime-configs', {
      name: 'oc-old-cfg',
      runtimeId: ocOld.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }
    });
    const role1 = await inject(workbench, 'POST', '/api/roles', {
      name: 'OC New Role',
      runtimeConfigId: cfg1.json().data.runtimeConfigId,
      instructions: 'new'
    });
    const role2 = await inject(workbench, 'POST', '/api/roles', {
      name: 'OC Old Role',
      runtimeConfigId: cfg2.json().data.runtimeConfigId,
      instructions: 'old'
    });

    const nowIso = new Date().toISOString();
    const execId = randomUUID();
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, native_session_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ses_wb_1', 'succeeded', ?, NULL, 1, 0, ?, ?)`
      )
      .run(
        execId,
        randomUUID(),
        ocNew.runtimeId,
        role1.json().data.roleId,
        JSON.stringify({ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash' }),
        nowIso,
        nowIso
      );
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_execution_events (execution_id, sequence, kind, occurred_at, data_json)
         VALUES (?, 1, 'usage', ?, ?)`
      )
      .run(execId, nowIso, JSON.stringify({ usage: { tokens: { input: 250, output: 50 } } }));

    // GET /api/runtimes/kinds/opencode/usage?days=7 merges both installs + 1x native opencode.db (300 + 700 = 1000)
    const kindUsage = await inject(workbench, 'GET', '/api/runtimes/kinds/opencode/usage?days=7');
    expect(kindUsage.statusCode).toBe(200);
    const kindData = kindUsage.json().data;
    expect(kindData.totals.executions).toBe(1);
    expect(kindData.totals.totalTokens).toBe(1000);
    expect(kindData.nativeUsage).toEqual({
      supported: true,
      sessions: 1,
      turns: 1,
      totalTokens: 700
    });
    expect(kindData.linkedRoles).toEqual([
      expect.objectContaining({
        roleId: role1.json().data.roleId,
        boundToRuntime: true,
        runtimeId: ocNew.runtimeId,
        runtimeVersion: 'v2.3.2',
        totalTokens: 300,
        tokenShare: 0.3
      }),
      expect.objectContaining({
        roleId: role2.json().data.roleId,
        boundToRuntime: true,
        runtimeId: ocOld.runtimeId,
        runtimeVersion: 'v2.2.7',
        totalTokens: 0,
        tokenShare: 0
      })
    ]);

    // Invalid kind or days -> 400
    expect((await inject(workbench, 'GET', '/api/runtimes/kinds/unknown-cli/usage?days=7')).statusCode).toBe(400);
    expect((await inject(workbench, 'GET', '/api/runtimes/kinds/opencode/usage?days=15')).statusCode).toBe(400);
  });

  it('RUX-1: runs non-blocking startup auto-sync cleanly on createWorkbenchApp(autoSyncRuntimesOnStart=true) and launchWorkbench default, draining safely on close', async () => {
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates: [
            {
              kind: 'codex',
              executablePath: '/opt/homebrew/bin/codex',
              observedPath: '/opt/homebrew/bin/codex',
              source: 'path',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            }
          ]
        };
      }
    };

    const appWithAutoSync = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      autoSyncRuntimesOnStart: true,
      runtimeDiscovery: discovery,
      runtimeProbeVersion: async () => {
        probeStarted();
        await probeGate;
        return 'v0.170.0';
      }
    });
    await probeStartedPromise;
    // Close while startup sync is still in flight -> must drain before closing DB (zero errors)
    const closing = appWithAutoSync.close();
    releaseProbe();
    await expect(closing).resolves.toBeUndefined();

    // Verify launchWorkbench defaults BOTH autoSyncRuntimesOnStart=true and nativeHistoricalUsage enabled
    const homeDir = temporaryDirectory();
    const piDir = path.join(homeDir, '.pi', 'agent', 'sessions', '--tmp--');
    mkdirSync(piDir, { recursive: true });
    const piSession = path.join(piDir, 'pi-launch.jsonl');
    const nowIso = new Date().toISOString();
    writeFileSync(
      piSession,
      [
        JSON.stringify({ type: 'session', id: 'pi-launch-sess', timestamp: nowIso }),
        JSON.stringify({
          type: 'message',
          timestamp: nowIso,
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            usage: { input: 90, output: 10, cacheRead: 0, cacheWrite: 0 }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(piSession, new Date(), new Date());

    const launched = await launchWorkbench({
      dataDir: temporaryDirectory(),
      host: '127.0.0.1',
      port: 0,
      runtimeDiscovery: {
        async discover() {
          return {
            observedAt: nowIso,
            status: 'complete',
            candidates: [
              {
                kind: 'pi',
                executablePath: '/opt/homebrew/bin/pi',
                observedPath: '/opt/homebrew/bin/pi',
                source: 'path',
                version: null,
                adapter: { status: 'available', reasonCode: 'pi_adapter' }
              }
            ]
          };
        }
      },
      runtimeProbeVersion: async () => 'v1.6.0',
      runtimeNativeHistoricalUsage: { enabled: true, homeDir, env: {} }
    });
    openApps.push(launched);

    // Wait briefly for background startup sync to register pi automatically
    let syncedInstalls: unknown[] = [];
    for (let i = 0; i < 40; i += 1) {
      const listed = await inject(launched, 'GET', '/api/runtimes');
      syncedInstalls = listed.json().data as unknown[];
      if (syncedInstalls.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(syncedInstalls).toHaveLength(1);

    const piUsage = await inject(launched, 'GET', '/api/runtimes/kinds/pi/usage?days=7');
    expect(piUsage.statusCode).toBe(200);
    expect(piUsage.json().data.totals.executions).toBe(0);
    expect(piUsage.json().data.totals.successRate).toBeNull();
    expect(piUsage.json().data.nativeUsage).toEqual({
      supported: true,
      sessions: 1,
      turns: 1,
      totalTokens: 100
    });

    // RUX1-08: Verify launchWorkbench default (without explicit runtimeNativeHistoricalUsage)
    // enables native historical usage using isolated temp HOME / PI_CODING_AGENT_DIR (never host HOME!),
    // whereas createWorkbenchApp default keeps native historical usage disabled.
    const defaultApp = await createWorkbenchApp({ dataDir: temporaryDirectory() });
    openApps.push(defaultApp);
    const isolatedUsage = await inject(defaultApp, 'GET', '/api/runtimes/kinds/pi/usage?days=7');
    expect(isolatedUsage.statusCode).toBe(200);
    expect(isolatedUsage.json().data.nativeUsage).toBeUndefined();

    const isolatedHome = temporaryDirectory();
    const isolatedPiAgentDir = path.join(isolatedHome, '.pi', 'agent');
    const isolatedPiSessionsDir = path.join(isolatedPiAgentDir, 'sessions', '--isolated--');
    mkdirSync(isolatedPiSessionsDir, { recursive: true });
    const isolatedPiFile = path.join(isolatedPiSessionsDir, 'default-launch.jsonl');
    writeFileSync(
      isolatedPiFile,
      [
        JSON.stringify({ type: 'session', id: 'pi-default-launch-sess', timestamp: nowIso }),
        JSON.stringify({
          type: 'message',
          timestamp: nowIso,
          message: {
            role: 'assistant',
            provider: 'openai',
            model: 'gpt-5',
            usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 }
          }
        })
      ].join('\n') + '\n'
    );
    utimesSync(isolatedPiFile, new Date(), new Date());

    const prevHome = process.env.HOME;
    const prevPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevOpenCodeDb = process.env.OPENCODE_DB;
    process.env.HOME = isolatedHome;
    process.env.PI_CODING_AGENT_DIR = isolatedPiAgentDir;
    delete process.env.OPENCODE_DB;
    try {
      const defaultLaunched = await launchWorkbench({
        dataDir: temporaryDirectory(),
        host: '127.0.0.1',
        port: 0,
        autoSyncRuntimesOnStart: false
      });
      openApps.push(defaultLaunched);
      const defaultLaunchedUsage = await inject(
        defaultLaunched,
        'GET',
        '/api/runtimes/kinds/pi/usage?days=7'
      );
      expect(defaultLaunchedUsage.statusCode).toBe(200);
      expect(defaultLaunchedUsage.json().data.totals.executions).toBe(0);
      expect(defaultLaunchedUsage.json().data.totals.successRate).toBeNull();
      expect(defaultLaunchedUsage.json().data.nativeUsage).toEqual({
        supported: true,
        sessions: 1,
        turns: 1,
        totalTokens: 150
      });
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiAgentDir;
      if (prevOpenCodeDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = prevOpenCodeDb;
    }

    // RUX1-08: launchWorkbench production entry with default autoSyncRuntimesOnStart=true
    // drains an in-flight startup probe cleanly on workbench.close() without closed-DB errors.
    let releaseLaunchProbe!: () => void;
    const launchProbeGate = new Promise<void>((resolve) => {
      releaseLaunchProbe = resolve;
    });
    let launchProbeStarted!: () => void;
    const launchProbeStartedPromise = new Promise<void>((resolve) => {
      launchProbeStarted = resolve;
    });
    const launchedWithInFlightSync = await launchWorkbench({
      dataDir: temporaryDirectory(),
      host: '127.0.0.1',
      port: 0,
      runtimeDiscovery: discovery,
      runtimeProbeVersion: async () => {
        launchProbeStarted();
        await launchProbeGate;
        return 'v0.170.0';
      },
      runtimeNativeHistoricalUsage: { enabled: false }
    });
    await launchProbeStartedPromise;
    const launchClosing = launchedWithInFlightSync.close();
    releaseLaunchProbe();
    await expect(launchClosing).resolves.toBeUndefined();
  });

  it('RUX-1: POST /api/credentials accepts optional providerId and rejects invalid or mcp providerId with HTTP 400', async () => {
    const secrets = new Map<string, string>();
    const secretStore: SecretStore = {
      async putNew(ref: CredentialRef, secret: string) {
        secrets.set(ref.credentialId, secret);
      },
      async replaceOwned(ref: CredentialRef, secret: string) {
        secrets.set(ref.credentialId, secret);
      },
      async read(ref: CredentialRef) {
        return secrets.get(ref.credentialId) ?? '';
      },
      async deleteOwned(ref: CredentialRef) {
        secrets.delete(ref.credentialId);
      }
    };
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      catalogSecretStore: secretStore
    });
    openApps.push(workbench);

    const created = await inject(workbench, 'POST', '/api/credentials', {
      alias: 'Anthropic Prod',
      usage: 'model-provider',
      providerId: 'anthropic',
      secret: 'sk-ant-test'
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().data.providerId).toBe('anthropic');

    const listed = await inject(workbench, 'GET', '/api/credentials');
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data[0].providerId).toBe('anthropic');

    const badFormat = await inject(workbench, 'POST', '/api/credentials', {
      alias: 'Bad',
      usage: 'model-provider',
      providerId: 'BAD PROVIDER',
      secret: 'sk-test'
    });
    expect(badFormat.statusCode).toBe(400);

    const badMcp = await inject(workbench, 'POST', '/api/credentials', {
      alias: 'Bad MCP',
      usage: 'mcp',
      providerId: 'openai',
      secret: 'mcp-secret'
    });
    expect(badMcp.statusCode).toBe(400);

    // RUX1-09: providerId: null is treated as omitted on HTTP POST /api/credentials
    const nullModelProvider = await inject(workbench, 'POST', '/api/credentials', {
      alias: 'Null Provider Model',
      usage: 'model-provider',
      providerId: null,
      secret: 'sk-null-ok'
    });
    expect(nullModelProvider.statusCode).toBe(201);
    expect(nullModelProvider.json().data.providerId).toBeUndefined();
    expect('providerId' in nullModelProvider.json().data).toBe(false);

    const nullMcpProvider = await inject(workbench, 'POST', '/api/credentials', {
      alias: 'Null Provider MCP',
      usage: 'mcp',
      providerId: null,
      secret: 'mcp-null-ok'
    });
    expect(nullMcpProvider.statusCode).toBe(201);
    expect(nullMcpProvider.json().data.providerId).toBeUndefined();
  });

  it('RUX-3: launchWorkbench warms 90-day native usage cache after startup auto-sync (0 disk re-reads on 7/30/90d switches) and drains cleanly on mid-warmup close', async () => {
    const homeDir = temporaryDirectory();
    const nowDate = new Date();
    const day2Iso = new Date(nowDate.getTime() - 2 * 86_400_000).toISOString();
    const day25Iso = new Date(nowDate.getTime() - 25 * 86_400_000).toISOString();
    const day60Iso = new Date(nowDate.getTime() - 60 * 86_400_000).toISOString();

    const agyLogs1 = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', 'agy-warm-1', '.system_generated', 'logs');
    mkdirSync(agyLogs1, { recursive: true });
    const agyFile1 = path.join(agyLogs1, 'transcript.jsonl');
    writeFileSync(
      agyFile1,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        status: 'DONE',
        created_at: day2Iso,
        model: 'gemini-4-neon-xhigh',
        input_tokens: 300,
        cache_read_tokens: 700,
        output_tokens: 100
      })}\n`
    );
    utimesSync(agyFile1, new Date(day2Iso), new Date(day2Iso));

    const agyLogs2 = path.join(homeDir, '.gemini', 'antigravity', 'brain', 'agy-warm-2', '.system_generated', 'logs');
    mkdirSync(agyLogs2, { recursive: true });
    const agyFile2 = path.join(agyLogs2, 'transcript.jsonl');
    writeFileSync(
      agyFile2,
      `${JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        status: 'DONE',
        created_at: day60Iso,
        model: 'claude-sonnet-5-5-high',
        input_tokens: 500,
        cache_read_tokens: 1500,
        output_tokens: 200
      })}\n`
    );
    utimesSync(agyFile2, new Date(day60Iso), new Date(day60Iso));

    const ocDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    mkdirSync(path.dirname(ocDbPath), { recursive: true });
    const ocDb = new DatabaseSync(ocDbPath);
    try {
      ocDb.exec(`
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      const ins = ocDb.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
      );
      ins.run(
        'oc-w1',
        'oc-warm-s1',
        Date.parse(day2Iso),
        Date.parse(day2Iso),
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          time: { completed: Date.parse(day2Iso) },
          tokens: { input: 400, output: 100 }
        })
      );
      ins.run(
        'oc-w2',
        'oc-warm-s2',
        Date.parse(day25Iso),
        Date.parse(day25Iso),
        JSON.stringify({
          role: 'assistant',
          providerID: 'opencode-go',
          modelID: 'deepseek-v4.1-flash',
          time: { completed: Date.parse(day25Iso) },
          tokens: { input: 800, output: 200 }
        })
      );
    } finally {
      ocDb.close();
    }

    const streamSpy = vi.spyOn(fsSync, 'createReadStream');
    const OriginalWorker = workerThreads.Worker;
    const workerSpy = vi.spyOn(workerThreads, 'Worker').mockImplementation(
      function (...args: ConstructorParameters<typeof OriginalWorker>) {
        return new OriginalWorker(...args);
      } as unknown as typeof OriginalWorker
    );

    const launched = await launchWorkbench({
      dataDir: temporaryDirectory(),
      host: '127.0.0.1',
      port: 0,
      runtimeDiscovery: {
        async discover() {
          return {
            observedAt: nowDate.toISOString(),
            status: 'complete',
            candidates: [
              {
                kind: 'antigravity',
                executablePath: '/opt/homebrew/bin/agy',
                observedPath: '/opt/homebrew/bin/agy',
                source: 'path',
                version: null,
                adapter: { status: 'available', reasonCode: 'antigravity_adapter' }
              },
              {
                kind: 'opencode',
                executablePath: '/opt/homebrew/bin/opencode',
                observedPath: '/opt/homebrew/bin/opencode',
                source: 'path',
                version: null,
                adapter: { status: 'available', reasonCode: 'opencode_adapter' }
              }
            ]
          };
        }
      },
      runtimeProbeVersion: async (_exe, kind) => (kind === 'opencode' ? 'v2.3.2' : 'v1.5.20'),
      runtimeNativeHistoricalUsage: { enabled: true, homeDir, env: {} }
    });
    openApps.push(launched);

    // Wait for background startup auto-sync + sequential 90d warm-up to touch both brands
    for (let i = 0; i < 80; i += 1) {
      const agyStreamWarmed = streamSpy.mock.calls.some(
        (call) => typeof call[0] === 'string' && call[0].endsWith('transcript.jsonl')
      );
      const ocWorkerWarmed = workerSpy.mock.calls.length > 0;
      if (agyStreamWarmed && ocWorkerWarmed) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // Give the final warm-up write to cache a tick to settle
    await new Promise((resolve) => setTimeout(resolve, 40));

    streamSpy.mockClear();
    workerSpy.mockClear();

    // Every subsequent HTTP window switch (7d / 30d / 90d) hits the warmed cache with 0 disk re-reads!
    const agy7 = await inject(launched, 'GET', '/api/runtimes/kinds/antigravity/usage?days=7');
    const agy30 = await inject(launched, 'GET', '/api/runtimes/kinds/antigravity/usage?days=30');
    const agy90 = await inject(launched, 'GET', '/api/runtimes/kinds/antigravity/usage?days=90');
    const oc7 = await inject(launched, 'GET', '/api/runtimes/kinds/opencode/usage?days=7');
    const oc30 = await inject(launched, 'GET', '/api/runtimes/kinds/opencode/usage?days=30');
    const oc90 = await inject(launched, 'GET', '/api/runtimes/kinds/opencode/usage?days=90');

    expect(agy7.statusCode).toBe(200);
    expect(agy7.json().data.totals.totalTokens).toBe(1100);
    expect(agy30.json().data.totals.totalTokens).toBe(1100);
    expect(agy90.json().data.totals.totalTokens).toBe(1100 + 2200);
    expect(oc7.json().data.totals.totalTokens).toBe(500);
    expect(oc30.json().data.totals.totalTokens).toBe(1500);
    expect(oc90.json().data.totals.totalTokens).toBe(1500);

    expect(
      streamSpy.mock.calls.filter(
        (call) => typeof call[0] === 'string' && call[0].endsWith('transcript.jsonl')
      )
    ).toHaveLength(0);
    expect(workerSpy).toHaveBeenCalledTimes(0);

    streamSpy.mockRestore();
    workerSpy.mockRestore();

    // Mid-warmup close drain test: closing while first brand's warm-up is still in flight
    // must wait for that single in-flight call, skip remaining brands, and close DB cleanly!
    const baseModules = createWorkbenchModules({
      runtimeDiscovery: {
        async discover() {
          return { observedAt: nowDate.toISOString(), status: 'complete', candidates: [] };
        }
      }
    });
    const warmedKinds: string[] = [];
    let releaseFirstWarmup!: () => void;
    const firstWarmupGate = new Promise<void>((resolve) => {
      releaseFirstWarmup = resolve;
    });
    let firstWarmupStarted!: () => void;
    const firstWarmupStartedPromise = new Promise<void>((resolve) => {
      firstWarmupStarted = resolve;
    });

    const stubInstallations = [
      {
        runtimeId: randomUUID(),
        kind: 'opencode',
        executablePath: '/opt/bin/opencode',
        version: '2.3.2',
        capabilities: {},
        registeredAt: nowDate.toISOString()
      },
      {
        runtimeId: randomUUID(),
        kind: 'antigravity',
        executablePath: '/opt/bin/agy',
        version: '1.5.20',
        capabilities: {},
        registeredAt: nowDate.toISOString()
      }
    ] as const;

    const appClosingMidWarmup = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      autoSyncRuntimesOnStart: true,
      runtimeNativeHistoricalUsage: { enabled: true, homeDir, env: {} },
      modules: {
        ...baseModules,
        runtime: {
          ...baseModules.runtime,
          availability: {
            ...baseModules.runtime.availability,
            installations: 'available',
            execution: 'available'
          },
          installations: {
            ...baseModules.runtime.installations,
            list: async () => stubInstallations,
            syncDiscovered: async () => ({
              installations: stubInstallations,
              preferences: {},
              discoveryStatus: 'complete',
              warnings: [],
              syncedAt: nowDate.toISOString()
            })
          },
          executions: {
            ...baseModules.runtime.executions,
            summarizeKindUsage: async (req) => {
              warmedKinds.push(req.kind);
              if (warmedKinds.length === 1) {
                firstWarmupStarted();
                await firstWarmupGate;
              }
              return {
                contractVersion: 'workbench.v1',
                runtimeId: '',
                kind: req.kind,
                days: req.days ?? 30,
                windowStart: day60Iso,
                windowEnd: nowDate.toISOString(),
                activeExecutions: 0,
                totals: {
                  executions: 0,
                  succeeded: 0,
                  failed: 0,
                  interrupted: 0,
                  running: 0,
                  successRate: null,
                  inputTokens: 0,
                  outputTokens: 0,
                  reasoningTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  totalTokens: 0,
                  cacheHitRate: null
                },
                daily: [],
                byScope: [],
                byModel: []
              };
            }
          }
        }
      }
    });

    await firstWarmupStartedPromise;
    const closingPromise = appClosingMidWarmup.close();
    releaseFirstWarmup();
    await expect(closingPromise).resolves.toBeUndefined();
    // Only the first brand started before close; the second brand ('antigravity') was aborted by closing=true!
    expect(warmedKinds).toEqual(['opencode']);
  });

  it('RUX3-03: serves /api/health concurrently while cold multi-thousand-row OpenCode SQLite scan runs off-thread in worker_threads', async () => {
    const homeDir = temporaryDirectory();
    const ocDbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    mkdirSync(path.dirname(ocDbPath), { recursive: true });
    const nowMs = Date.now();
    const rowCount = 25_000;
    const ocDb = new DatabaseSync(ocDbPath);
    try {
      ocDb.exec(`
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      ocDb.exec('BEGIN');
      const ins = ocDb.prepare(
        'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
      );
      const pad = 'x'.repeat(512);
      for (let i = 0; i < rowCount; i += 1) {
        const ts = nowMs - (i % 60) * 86_400_000;
        ins.run(
          `m-${i}`,
          `s-${i % 200}`,
          ts,
          ts,
          JSON.stringify({
            role: 'assistant',
            providerID: 'opencode-go',
            modelID: 'deepseek-v4.1-flash',
            time: { created: ts, completed: ts },
            tokens: { input: 100, output: 20 },
            pad
          })
        );
      }
      ocDb.exec('COMMIT');
    } finally {
      ocDb.close();
    }

    let observedCache: NativeHistoricalUsageCache | undefined;
    let resolveScanStarted!: () => void;
    const scanStartedPromise = new Promise<void>((resolve) => {
      resolveScanStarted = resolve;
    });
    const origRunScan = NativeHistoricalUsageCache.prototype.runOpenCodeSqliteScan;
    const runScanSpy = vi
      .spyOn(NativeHistoricalUsageCache.prototype, 'runOpenCodeSqliteScan')
      .mockImplementation(function (
        this: NativeHistoricalUsageCache,
        fingerprint,
        horizonStartMs,
        maxSnapshotBytes,
        runner
      ) {
        observedCache = this;
        return origRunScan.call(
          this,
          fingerprint,
          horizonStartMs,
          maxSnapshotBytes,
          (registerWorker, unregisterWorker, onScanStarted, onScanCompleted) =>
            runner(
              registerWorker,
              unregisterWorker,
              (scanStartedNs) => {
                onScanStarted(scanStartedNs);
                resolveScanStarted();
              },
              onScanCompleted
            )
        );
      });

    try {
      const launched = await launchWorkbench({
        dataDir: temporaryDirectory(),
        host: '127.0.0.1',
        port: 0,
        autoSyncRuntimesOnStart: false,
        runtimeNativeHistoricalUsage: { enabled: true, homeDir, env: {} }
      });
      openApps.push(launched);

      const address = launched.app.server.address();
      expect(address && typeof address === 'object').toBe(true);
      const baseUrl = `http://127.0.0.1:${(address as { port: number }).port}`;

      const usagePromise = fetch(`${baseUrl}/api/runtimes/kinds/opencode/usage?days=90`).then(
        async (res) => {
          const body = (await res.json()) as { data: { totals: { totalTokens: number } } };
          return { status: res.status, body };
        }
      );

      // Wait deterministically until the worker thread reports phase='started' before scanOpenCodeSqliteCandidates
      await scanStartedPromise;
      expect(observedCache).toBeDefined();
      const statsBeforeHealth = observedCache!.getStats();
      expect(statsBeforeHealth.sqliteScansStarted).toBeGreaterThanOrEqual(1);
      expect(statsBeforeHealth.sqliteScansCompleted).toBe(0);

      // Fire /api/health while the SQLite worker scan is actively running and record process-wide monotonic timestamp
      const healthStart = performance.now();
      const healthRes = await fetch(`${baseUrl}/api/health`);
      const healthReturnedNs = process.hrtime.bigint();
      const healthLatencyMs = performance.now() - healthStart;
      const statsAtHealthReturn = observedCache!.getStats();
      expect(healthRes.status).toBe(200);
      expect(statsAtHealthReturn.sqliteScansStarted).toBeGreaterThanOrEqual(1);
      expect(statsAtHealthReturn.sqliteScansCompleted).toBe(0);
      expect(healthLatencyMs).toBeLessThan(200);

      // Finally wait for the cold worker scan HTTP request to complete and verify exact monotonic interval overlap
      const usageResult = await usagePromise;
      expect(usageResult.status).toBe(200);
      expect(usageResult.body.data.totals.totalTokens).toBe(rowCount * 120);
      const finalStats = observedCache!.getStats();
      expect(finalStats.sqliteScansCompleted).toBeGreaterThanOrEqual(1);
      expect(finalStats.lastSqliteScanStartedNs).toBeTypeOf('bigint');
      expect(finalStats.lastSqliteScanFinishedNs).toBeTypeOf('bigint');
      expect(finalStats.lastSqliteScanStartedNs!).toBeGreaterThan(0n);
      expect(healthReturnedNs).toBeGreaterThan(finalStats.lastSqliteScanStartedNs!);
      expect(healthReturnedNs).toBeLessThan(finalStats.lastSqliteScanFinishedNs!);
    } finally {
      runScanSpy.mockRestore();
    }
  });

  it('RUX3-06: direct workbench.app.close() sets closing in preClose to halt remaining brand warm-up while an HTTP request is still in flight', async () => {
    const nowDate = new Date();
    const day60Iso = new Date(nowDate.getTime() - 60 * 86_400_000).toISOString();
    const { startWorkbenchStartupSync } = await import('../src/app.js');

    const warmedKinds: string[] = [];
    let releaseFirstWarmup!: () => void;
    const firstWarmupGate = new Promise<void>((resolve) => {
      releaseFirstWarmup = resolve;
    });
    let firstWarmupStarted!: () => void;
    const firstWarmupStartedPromise = new Promise<void>((resolve) => {
      firstWarmupStarted = resolve;
    });
    let releaseHttp!: () => void;
    const httpGate = new Promise<void>((resolve) => {
      releaseHttp = resolve;
    });
    let httpEntered!: () => void;
    const httpEnteredPromise = new Promise<void>((resolve) => {
      httpEntered = resolve;
    });

    const stubInstallations = [
      {
        runtimeId: randomUUID(),
        kind: 'opencode',
        executablePath: '/opt/bin/opencode',
        version: '2.3.2',
        capabilities: {},
        registeredAt: nowDate.toISOString()
      },
      {
        runtimeId: randomUUID(),
        kind: 'antigravity',
        executablePath: '/opt/bin/agy',
        version: '1.5.20',
        capabilities: {},
        registeredAt: nowDate.toISOString()
      }
    ] as const;

    const baseModules = createWorkbenchModules({
      runtimeDiscovery: {
        async discover() {
          return { observedAt: nowDate.toISOString(), status: 'complete', candidates: [] };
        }
      }
    });
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      autoSyncRuntimesOnStart: false,
      runtimeNativeHistoricalUsage: { enabled: true, homeDir: temporaryDirectory(), env: {} },
      modules: {
        ...baseModules,
        runtime: {
          ...baseModules.runtime,
          availability: {
            ...baseModules.runtime.availability,
            installations: 'available',
            execution: 'available'
          },
          installations: {
            ...baseModules.runtime.installations,
            list: async () => stubInstallations,
            syncDiscovered: async () => ({
              installations: stubInstallations,
              preferences: {},
              discoveryStatus: 'complete',
              warnings: [],
              syncedAt: nowDate.toISOString()
            })
          },
          executions: {
            ...baseModules.runtime.executions,
            summarizeKindUsage: async (req) => {
              if (req.kind === 'codex') {
                httpEntered();
                await httpGate;
              } else {
                warmedKinds.push(req.kind);
                if (warmedKinds.length === 1) {
                  firstWarmupStarted();
                  await firstWarmupGate;
                }
              }
              return {
                contractVersion: 'workbench.v1',
                runtimeId: '',
                kind: req.kind,
                days: req.days ?? 30,
                windowStart: day60Iso,
                windowEnd: nowDate.toISOString(),
                activeExecutions: 0,
                totals: {
                  executions: 0,
                  succeeded: 0,
                  failed: 0,
                  interrupted: 0,
                  running: 0,
                  successRate: null,
                  inputTokens: 0,
                  outputTokens: 0,
                  reasoningTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  totalTokens: 0,
                  cacheHitRate: null
                },
                daily: [],
                byScope: [],
                byModel: []
              };
            }
          }
        }
      }
    });
    openApps.push(workbench);

    await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const addr = workbench.app.server.address() as { port: number };
    try {
      startWorkbenchStartupSync(workbench);
      await firstWarmupStartedPromise;

      // Start an in-flight HTTP request that keeps Fastify paused between `preClose` and `onClose`
      const inFlightHttp = fetch(
        `http://127.0.0.1:${addr.port}/api/runtimes/kinds/codex/usage?days=7`,
        { headers: { connection: 'close' } }
      );
      await httpEnteredPromise;

      // Call `workbench.app.close()` DIRECTLY (bypassing `workbench.close()`):
      // `preClose` must flip `closing = true` immediately, BEFORE `httpGate` resolves!
      const appClosing = workbench.app.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Release first warm-up brand while HTTP is STILL blocked (so `onClose` has NOT run yet!)
      releaseFirstWarmup();
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Because `preClose` already set `closing = true`, second brand ('antigravity') MUST NOT start!
      expect(warmedKinds).toEqual(['opencode']);

      // Now release HTTP -> `app.close()` finishes draining and runs `onClose` cleanly!
      releaseHttp();
      const httpRes = await inFlightHttp;
      await httpRes.text();
      expect(httpRes.status).toBe(200);
      await expect(appClosing).resolves.toBeUndefined();
      expect(warmedKinds).toEqual(['opencode']);
    } finally {
      releaseFirstWarmup();
      releaseHttp();
    }
  });

  it('RUX-4A: exposes OpenCode isDefault first via GET /api/runtimes/:runtimeId/auth-status without leaking opencode apiKey or proxy credentials', async () => {
    const root = temporaryDirectory();
    const xdgData = path.join(root, 'xdg-data');
    const xdgConfig = path.join(root, 'xdg-config');
    mkdirSync(path.join(xdgData, 'opencode'), { recursive: true });
    mkdirSync(path.join(xdgConfig, 'opencode'), { recursive: true });
    writeFileSync(path.join(xdgData, 'opencode', 'opencode.db'), '');
    writeFileSync(
      path.join(xdgConfig, 'opencode', 'opencode.jsonc'),
      `{
        // User default model
        "model": "opencode-go/deepseek-v4.1-flash",
        "provider": {
          "opencode-go": { "options": { "apiKey": "sk-route-secret-never-leak" } },
        },
      }`
    );

    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtimeStore = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = '66666666-6666-4666-8666-666666666666';
    runtimeStore.createInstallation({
      runtimeId,
      kind: 'opencode',
      executablePath: '/opt/opencode/bin/opencode',
      version: 'v2.4.3',
      capabilities: {},
      registeredAt: '2026-12-04T00:00:00.000Z'
    });

    const authProxy = 'http://alice:proxysecret@127.0.0.1:7897';
    let capturedQueryEnv: Readonly<Record<string, string | null | undefined>> | undefined;
    const statusService = new OarNativeStatusService({
      store: runtimeStore,
      dataRoot: path.join(root, 'runtime-data'),
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      nativeDataDirectory: xdgData,
      homeDirectory: root,
      hostEnv: {
        HOME: root,
        XDG_CONFIG_HOME: xdgConfig,
        HTTPS_PROXY: authProxy
      },
      oarAdapter: {
        probeInstallation: vi.fn(),
        sessionCapabilities: vi.fn(),
        credentialsOf: vi.fn(),
        authStatus: vi.fn(async () => undefined),
        providers: vi.fn(async () => [
          {
            providerId: 'opencode-go',
            name: 'OpenCode Go',
            configured: true,
            methods: [{ type: 'api_key' as const, label: 'API key' }]
          }
        ]),
        listModels: vi.fn(async (_kind, _inst, opts) => {
          capturedQueryEnv = opts?.env;
          return {
            kind: 'ok' as const,
            models: [
              { id: 'opencode-go/beam-contributor', displayName: 'Beam Contributor' },
              { id: 'opencode-go/deepseek-v4.1-flash', displayName: 'DeepSeek v4.1 Flash' }
            ]
          };
        }),
        accountUsage: vi.fn(async () => undefined)
      }
    });

    const base = createWorkbenchModules();
    const workbench = await createWorkbenchApp({
      dataDir: path.join(root, 'app-data'),
      modules: {
        ...base,
        runtime: {
          ...base.runtime,
          nativeStatus: statusService
        }
      }
    });
    openApps.push(workbench);

    try {
      const response = await inject(workbench, 'GET', `/api/runtimes/${runtimeId}/auth-status`);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data.models).toEqual([
        {
          providerId: 'opencode-go',
          modelId: 'deepseek-v4.1-flash',
          displayName: 'DeepSeek v4.1 Flash',
          catalogSource: 'live',
          isDefault: true
        },
        {
          providerId: 'opencode-go',
          modelId: 'beam-contributor',
          displayName: 'Beam Contributor',
          catalogSource: 'live'
        }
      ]);
      expect(capturedQueryEnv?.HTTPS_PROXY).toBe(authProxy);
      expect(capturedQueryEnv?.NO_PROXY).toBe('localhost,127.0.0.1,::1');
      expect(capturedQueryEnv?.no_proxy).toBe('localhost,127.0.0.1,::1');
      const rawJson = JSON.stringify(body);
      expect(rawJson).not.toContain('sk-route-secret-never-leak');
      expect(rawJson).not.toContain('proxysecret');
      expect(rawJson).not.toContain('alice');
    } finally {
      db.close();
    }
  });

  it('RUX-5: passes refresh=1|true to nativeStatus.inspect, rejects invalid refresh values with 400, and warms supported runtimes in background', async () => {
    const supportedId = randomUUID();
    const unsupportedId = randomUUID();
    const inspectedCalls: Array<{ readonly runtimeId: string; readonly providerId?: string; readonly refresh?: boolean }> = [];
    let installationsList: Array<Record<string, unknown>> = [
      {
        runtimeId: supportedId,
        kind: 'codex',
        executablePath: '/opt/bin/codex',
        version: 'v0.170.0',
        capabilities: { metadata: { status: 'supported' } },
        registeredAt: '2026-12-04T00:00:00.000Z'
      },
      {
        runtimeId: unsupportedId,
        kind: 'codex',
        executablePath: '/opt/old/codex',
        version: 'v0.10.0',
        capabilities: { metadata: { status: 'unsupported', reasonCode: 'codex_version_unsupported' } },
        registeredAt: '2026-12-04T00:00:00.000Z'
      }
    ];
    let releaseWarmup!: () => void;
    let warmupStarted!: () => void;
    const warmupStartedPromise = new Promise<void>((resolve) => {
      warmupStarted = resolve;
    });
    const warmupGate = new Promise<void>((resolve) => {
      releaseWarmup = resolve;
    });

    const base = createWorkbenchModules();
    const workbench = await createWorkbenchApp({
      dataDir: temporaryDirectory(),
      modules: {
        ...base,
        runtime: {
          ...base.runtime,
          availability: {
            ...base.runtime.availability,
            installations: 'available',
            nativeStatus: 'available'
          },
          installations: {
            ...base.runtime.installations,
            list: vi.fn(async () => installationsList as never),
            getPreferences: vi.fn(async () => ({})),
            register: vi.fn(async () => installationsList[0] as never),
            syncDiscovered: vi.fn(async () => ({
              installations: installationsList as never,
              discoveryStatus: 'complete' as const,
              warnings: [],
              syncedAt: '2026-12-04T00:00:00.000Z'
            }))
          },
          nativeStatus: {
            inspect: vi.fn(async (req) => {
              inspectedCalls.push(req);
              if (req.refresh !== true && req.providerId === undefined) {
                warmupStarted();
                await warmupGate;
              }
              return {
                runtimeId: req.runtimeId,
                executablePath: '/opt/bin/codex',
                executableVersion: 'v0.170.0',
                checkedAt: '2026-12-04T00:00:00.000Z',
                nativeStore: { status: 'ready' as const },
                models: [],
                auth: {
                  providerId: req.providerId ?? 'openai',
                  status: 'present' as const
                }
              };
            })
          }
        }
      }
    });
    openApps.push(workbench);

    // Invalid ?refresh returns 400 invalid_request
    const badRefresh = await inject(workbench, 'GET', `/api/runtimes/${supportedId}/auth-status?refresh=maybe`);
    expect(badRefresh.statusCode).toBe(400);
    expect(badRefresh.json()).toMatchObject({ error: 'invalid_request' });

    // ?refresh=1 and ?refresh=true pass refresh: true; omitted does not include refresh property
    const rTrue = await inject(
      workbench,
      'GET',
      `/api/runtimes/${supportedId}/auth-status?providerId=openai&refresh=true`
    );
    expect(rTrue.statusCode).toBe(200);
    const rOne = await inject(
      workbench,
      'GET',
      `/api/runtimes/${supportedId}/auth-status?providerId=openai&refresh=1`
    );
    expect(rOne.statusCode).toBe(200);
    expect(inspectedCalls.slice(0, 2)).toEqual([
      { runtimeId: supportedId, providerId: 'openai', refresh: true },
      { runtimeId: supportedId, providerId: 'openai', refresh: true }
    ]);

    // POST /api/runtimes/sync returns immediately while warming only supported installations in background
    const syncRes = await inject(workbench, 'POST', '/api/runtimes/sync', {});
    expect(syncRes.statusCode).toBe(200);
    await warmupStartedPromise;
    expect(inspectedCalls.some((call) => call.runtimeId === supportedId && call.refresh === undefined)).toBe(true);
    expect(inspectedCalls.some((call) => call.runtimeId === unsupportedId)).toBe(false);

    // app.close() waits for in-flight warmup to drain cleanly before resolving
    const closePromise = workbench.close();
    releaseWarmup();
    await expect(closePromise).resolves.toBeUndefined();
  });
});

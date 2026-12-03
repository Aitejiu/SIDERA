import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  OAR_EXECUTABLE_RUNTIME_KINDS,
  OarInstallationRegistry,
  OpenCodeInstallationRegistry,
  createRuntimeModule,
  runtimeMigrations,
  RuntimeStore,
  type OarRuntimeAdapter,
  type RuntimeDatabase
} from '../src/index.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-installations-'));
  temporaryDirectories.push(directory);
  return directory;
}

function store(): RuntimeStore {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return new RuntimeStore(db as unknown as RuntimeDatabase);
}

function executable(root: string, name: string, version: string): string {
  const file = path.join(root, name);
  writeFileSync(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

function stubAdapter(
  overrides: Partial<OarRuntimeAdapter> = {}
): OarRuntimeAdapter {
  return {
    probeInstallation: vi.fn(async (_kind, executablePath) => ({
      kind: 'available' as const,
      via: 'executable' as const,
      command: executablePath,
      version: '2.3.2'
    })),
    sessionCapabilities: vi.fn(async (kind) => ({
      mcpTransports: kind === 'dsh' ? [] : ['stdio', 'http'],
      steer: kind === 'codex' || kind === 'pi',
      images: true
    })),
    credentialsOf: vi.fn(async () => undefined),
    authStatus: vi.fn(async () => undefined),
    providers: vi.fn(async () => undefined),
    listModels: vi.fn(async () => undefined),
    accountUsage: vi.fn(async () => undefined),
    ...overrides
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('explicit installation re-check', () => {
  it('re-probes a same-path upgrade and preserves the original runtimeId', async () => {
    const root = temporaryDirectory();
    const file = executable(root, 'codex', '0.170.0');
    const versions = ['v0.170.0', 'v0.171.0'];
    const registry = new OpenCodeInstallationRegistry({
      store: store(),
      probeVersion: async () => versions.shift() ?? 'v0.171.0'
    });
    const first = await registry.register({ executablePath: file, kind: 'codex' });
    const upgraded = await registry.register({ executablePath: file, kind: 'codex' });
    expect(upgraded.runtimeId).toBe(first.runtimeId);
    expect(upgraded.version).toBe('v0.171.0');
    expect(first.version).toBe('v0.170.0');
  });

  it('refreshes legacy adapter capabilities even when the version did not change', async () => {
    const root = temporaryDirectory();
    const file = executable(root, 'opencode', '1.17.0');
    const registryStore = store();
    registryStore.createInstallation({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      kind: 'opencode',
      executablePath: file,
      version: 'v1.17.0',
      capabilities: {
        execution: { status: 'supported', reasonCode: 'legacy', constraints: {} }
      },
      registeredAt: '2026-11-21T00:00:00.000Z'
    });
    const registry = new OpenCodeInstallationRegistry({
      store: registryStore,
      probeVersion: async () => 'v1.17.0'
    });
    const refreshed = await registry.register({ executablePath: file, kind: 'opencode' });
    expect(refreshed.runtimeId).toBe('11111111-1111-4111-8111-111111111111');
    expect(refreshed.capabilities.execution).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
    });
    expect(refreshed.capabilities.approvals).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_noninteractive_permissions'
    });
  });

  it('follows a retargeted symbolic link on explicit use while keeping the same registration', async () => {
    const root = temporaryDirectory();
    const firstTarget = executable(root, 'codex-a', '0.170.0');
    const secondTarget = executable(root, 'codex-b', '0.171.0');
    const link = path.join(root, 'codex');
    symlinkSync(firstTarget, link);
    const versions = ['v0.170.0', 'v0.171.0'];
    const registry = new OpenCodeInstallationRegistry({
      store: store(),
      probeVersion: async () => versions.shift() ?? 'v0.171.0'
    });
    const first = await registry.register({ executablePath: link, kind: 'codex' });
    rmSync(link, { force: true });
    symlinkSync(secondTarget, link);
    const relinked = await registry.register({ executablePath: link, kind: 'codex' });
    expect(relinked.runtimeId).toBe(first.runtimeId);
    expect(relinked.executablePath).toBe(path.resolve(link));
    expect(relinked.version).toBe('v0.171.0');
  });
});

describe('OAR-1 14-runtime registration and capability projection', () => {
  it('registers all 14 OAR CLI kinds with brand metadata and truthful OAR capabilities', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      oarAdapter: stubAdapter()
    });
    try {
      for (const kind of OAR_EXECUTABLE_RUNTIME_KINDS) {
        const installed = await runtime.installations.register({
          executablePath: `/opt/oar/bin/${kind}`,
          kind
        });
        expect(installed.kind).toBe(kind);
        expect(installed.version).toBe('v2.3.2');
        expect(installed.brand?.name).toBeTruthy();
        expect(installed.capabilities.execution).toMatchObject({ status: 'supported' });
        expect(installed.capabilities.session).toMatchObject({ status: 'supported' });
        expect(installed.capabilities.approvals).toEqual({
          status: 'unsupported',
          reasonCode: 'oar_noninteractive_permissions',
          constraints: {}
        });
        if (kind === 'codex' || kind === 'claude') {
          expect(installed.capabilities.move).toMatchObject({
            status: 'supported',
            reasonCode: 'oar_cross_cwd_resume'
          });
        } else {
          expect(installed.capabilities.move).toMatchObject({
            status: 'unsupported',
            reasonCode: 'oar_resume_cwd_unsupported'
          });
        }
        if (kind === 'dsh') {
          expect(installed.capabilities.resources).toMatchObject({
            status: 'unsupported',
            reasonCode: 'oar_mcp_transports_unsupported'
          });
        } else {
          expect(installed.capabilities.resources).toMatchObject({
            status: 'supported',
            reasonCode: 'oar_mcp_transports'
          });
        }
        if (kind !== 'codex') {
          expect(installed.capabilities.interactiveTerminal).toMatchObject({
            status: 'unsupported',
            reasonCode: 'protocol_adapter_no_pty'
          });
        }
      }

      const descriptors = runtime.registry.list();
      expect(descriptors).toHaveLength(14);
      expect(descriptors.every((descriptor) => descriptor.brand !== undefined)).toBe(true);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('derives real OAR installedSessionCapabilities without mocking when probeVersion is used', async () => {
    const registry = new OarInstallationRegistry({
      store: store(),
      probeVersion: async (_exec, kind) => (kind === 'opencode' ? 'v2.3.2' : 'v2.5.0')
    });
    const codex = await registry.register({ executablePath: '/opt/codex', kind: 'codex' });
    const dsh = await registry.register({ executablePath: '/opt/dsh', kind: 'dsh' });
    const bottega = await registry.register({ executablePath: '/opt/bottega', kind: 'bottega' });
    const antigravity = await registry.register({
      executablePath: '/opt/agy',
      kind: 'antigravity'
    });

    expect(codex.brand?.name).toBe('Codex');
    expect(codex.suggestedMinVersion).toBe('0.166.0');
    expect(codex.capabilities.move).toMatchObject({ status: 'supported' });
    expect(codex.capabilities.resources).toMatchObject({ status: 'supported' });
    expect(codex.capabilities.approvals).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_noninteractive_permissions'
    });

    expect(dsh.brand?.name).toBe('DeepSeek Harness');
    expect(dsh.capabilities.move).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_resume_cwd_unsupported'
    });
    expect(dsh.capabilities.resources).toMatchObject({
      status: 'supported',
      reasonCode: 'oar_mcp_transports'
    });

    expect(bottega.brand?.name).toBe('Bottega');
    expect(bottega.capabilities.move).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_resume_cwd_unsupported'
    });
    expect(bottega.capabilities.resources).toMatchObject({
      status: 'unsupported',
      reasonCode: 'oar_mcp_transports_unsupported'
    });

    expect(antigravity.brand?.name).toBe('Antigravity');
    expect(antigravity.capabilities.execution).toMatchObject({ status: 'supported' });
  });

  it('maps OAR probeInstallation outcomes truthfully across available, unsupported, and not_found', async () => {
    const registryStore = store();
    const versionUnsupported = new OarInstallationRegistry({
      store: registryStore,
      oarAdapter: stubAdapter({
        probeInstallation: async () => ({
          kind: 'unsupported',
          code: 'version_unsupported',
          via: 'executable',
          command: '/opt/old-opencode',
          installedVersion: '1.17.0',
          requiredVersion: '>=1.18.30',
          reason: 'OpenCode 1.17.0 is below 1.18.30.'
        })
      })
    });
    const oldInstall = await versionUnsupported.register({
      executablePath: '/opt/old-opencode',
      kind: 'opencode'
    });
    expect(oldInstall.version).toBe('v1.17.0');
    expect(oldInstall.capabilities.execution).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
    });

    const unrecognized = new OarInstallationRegistry({
      store: store(),
      oarAdapter: stubAdapter({
        probeInstallation: async () => ({
          kind: 'unsupported',
          code: 'unrecognized_executable',
          via: 'executable',
          command: '/opt/not-claude',
          reason: 'Not Claude Code.'
        })
      })
    });
    await expect(
      unrecognized.register({ executablePath: '/opt/not-claude', kind: 'claude' })
    ).rejects.toMatchObject({ reasonCode: 'unrecognized_executable' });

    const missing = new OarInstallationRegistry({
      store: store(),
      oarAdapter: stubAdapter({
        probeInstallation: async () => ({ kind: 'not_found' })
      })
    });
    await expect(
      missing.register({ executablePath: '/opt/missing-codex', kind: 'codex' })
    ).rejects.toMatchObject({ reasonCode: 'installation_probe_failed' });
  });

  it('enforces OAR OpenCode v1/v2 version windows while rejecting gaps and unknown kinds', async () => {
    const registry = new OarInstallationRegistry({
      store: store(),
      oarAdapter: stubAdapter(),
      probeVersion: async (execPath) => {
        if (execPath.endsWith('v1-ok')) return 'v1.19.5';
        if (execPath.endsWith('v2-gap')) return 'v2.0.10';
        return 'v3.0.0';
      }
    });
    const v1Ok = await registry.register({ executablePath: '/opt/opencode-v1-ok', kind: 'opencode' });
    expect(v1Ok.capabilities.execution).toMatchObject({ status: 'supported' });

    const v2Gap = await registry.register({ executablePath: '/opt/opencode-v2-gap', kind: 'opencode' });
    expect(v2Gap.capabilities.execution).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
    });

    const v3Bad = await registry.register({ executablePath: '/opt/opencode-v3', kind: 'opencode' });
    expect(v3Bad.capabilities.execution).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
    });

    await expect(
      registry.register({ executablePath: '/opt/unknown', kind: 'cursor' })
    ).rejects.toMatchObject({ reasonCode: 'unsupported_runtime_kind' });
  });
});

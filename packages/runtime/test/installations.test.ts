import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  OpenCodeInstallationRegistry,
  runtimeMigrations,
  RuntimeStore,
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
    const file = executable(root, 'opencode', '1.19.5');
    const registryStore = store();
    registryStore.createInstallation({
      runtimeId: '11111111-1111-4111-8111-111111111111',
      kind: 'opencode',
      executablePath: file,
      version: 'v1.19.5',
      capabilities: {
        execution: { status: 'supported', reasonCode: 'legacy', constraints: {} }
      },
      registeredAt: '2026-11-21T00:00:00.000Z'
    });
    const registry = new OpenCodeInstallationRegistry({
      store: registryStore,
      probeVersion: async () => 'v1.19.5'
    });
    const refreshed = await registry.register({ executablePath: file, kind: 'opencode' });
    expect(refreshed.runtimeId).toBe('11111111-1111-4111-8111-111111111111');
    expect(refreshed.capabilities.execution).toMatchObject({
      status: 'unsupported',
      reasonCode: 'opencode_version_unsupported'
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

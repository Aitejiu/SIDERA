import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  createRuntimeModule,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeSecretReader
} from '../src/index.js';
import { codexEnvironment } from '../src/adapters/codex/client.js';
import { piEnvironment } from '../src/adapters/pi/client.js';

import {
  trustedNodeProbeEnvironment,
  withTrustedNodePath
} from '../src/host-node-path.js';

const directories: string[] = [];
function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-host-node-'));
  directories.push(directory);
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('trusted host Node launch path', () => {
  it('registers a Node-shebang Codex launcher under a desktop-minimal PATH and preserves standalone identity', async () => {
    const previousPath = process.env.PATH;
    const root = temporaryDirectory();
    const nodeLauncher = path.join(root, 'codex-node');
    const standaloneLauncher = path.join(root, 'codex-standalone');
    const piLauncher = path.join(root, 'pi-node');
    writeFileSync(
      nodeLauncher,
      '#!/usr/bin/env node\nif (process.argv.includes("--help")) console.log("Usage: codex app-server"); else console.log("codex-cli 0.170.0");\n',
      { mode: 0o755 }
    );
    writeFileSync(
      standaloneLauncher,
      '#!/bin/sh\nif [ "$1" = "app-server" ]; then printf "%s\\n" "Usage: codex app-server"; else printf "%s\\n" "codex-cli 0.169.0-alpha.11.1"; fi\n',
      { mode: 0o755 }
    );
    writeFileSync(
      piLauncher,
      '#!/usr/bin/env node\nconsole.log("1.5.2");\n',
      { mode: 0o755 }
    );
    chmodSync(nodeLauncher, 0o755);
    chmodSync(standaloneLauncher, 0o755);
    chmodSync(piLauncher, 0o755);
    process.env.PATH = '/usr/bin:/bin';
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const secretReader: RuntimeSecretReader = { async read() { throw new Error('unused'); } };
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot: path.join(root, 'runtime'),
      secretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer()
    });
    try {
      const node = await runtime.installations.register({
        executablePath: nodeLauncher,
        kind: 'codex'
      });
      expect(node.version).toBe('v0.170.0');
      expect(node.executablePath).toBe(nodeLauncher);
      const standalone = await runtime.installations.register({
        executablePath: standaloneLauncher,
        kind: 'codex'
      });
      expect(standalone.version).toBe('v0.169.0-alpha.11.1');
      expect(standalone.runtimeId).not.toBe(node.runtimeId);
      const pi = await runtime.installations.register({
        executablePath: piLauncher,
        kind: 'pi'
      });
      expect(pi.version).toBe('v1.5.2');
      expect(pi.executablePath).toBe(piLauncher);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await runtime.close();
      db.close();
    }
  });

  it('prepends the running host Node directory without duplicating it', () => {
    expect(withTrustedNodePath('/usr/bin:/bin', '/opt/workbench/node/bin/node')).toBe(
      '/opt/workbench/node/bin:/usr/bin:/bin'
    );
    expect(
      withTrustedNodePath('/usr/bin:/opt/workbench/node/bin:/bin', '/opt/workbench/node/bin/node')
    ).toBe('/opt/workbench/node/bin:/usr/bin:/bin');
  });

  it('bounds the probe environment to PATH/HOME/TMPDIR/locale and keeps unrelated keys out', () => {
    const env = trustedNodeProbeEnvironment({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp/work',
      LANG: 'zh_CN.UTF-8',
      LC_ALL: 'zh_CN.UTF-8',
      UNRELATED_SECRET: 'must-not-forward'
    });
    expect(env).toEqual({
      PATH: `${process.execPath.split('/').slice(0, -1).join('/')}:/usr/bin:/bin`,
      HOME: '/tmp/home',
      TMPDIR: '/tmp/work',
      LANG: 'C',
      LC_ALL: 'C'
    });
  });

  it('adds the trusted host Node directory to the actual Codex and Pi child environments', () => {
    const env = codexEnvironment({ codexHome: '/tmp/codex-home', pathEnv: '/usr/bin:/bin' });
    expect(env.PATH.split(':')[0]).toBe(path.dirname(process.execPath));
    expect(env.PATH).toContain('/usr/bin:/bin');
    expect(env).not.toHaveProperty('UNRELATED_SECRET');
    const pi = piEnvironment({ agentDir: '/tmp/pi-agent', pathEnv: '/usr/bin:/bin' });
    expect(pi.PATH.split(':')[0]).toBe(path.dirname(process.execPath));
    expect(pi.PI_CODING_AGENT_DIR).toBe('/tmp/pi-agent');
    expect(pi.PI_OFFLINE).toBe('1');
    expect(pi).not.toHaveProperty('UNRELATED_SECRET');
  });

  it('keeps a standalone/native executable environment valid when Node is already on PATH', () => {
    expect(withTrustedNodePath('/opt/node/bin:/usr/bin:/bin', '/opt/node/bin/node')).toBe(
      '/opt/node/bin:/usr/bin:/bin'
    );
  });
});

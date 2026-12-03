import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LocalRuntimeDiscovery,
  OAR_EXECUTABLE_RUNTIME_KINDS,
  createRuntimeModule,
  listOarRuntimeCatalog,
  runtimeMigrations,
  type RuntimeDatabase,
  type RuntimeInstallation
} from '../src/index.js';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-discovery-'));
  temporaryDirectories.push(directory);
  return directory;
}

function executable(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}

function discovery(
  input: ConstructorParameters<typeof LocalRuntimeDiscovery>[0]
): LocalRuntimeDiscovery {
  return new LocalRuntimeDiscovery(input);
}

function installation(
  runtimeId: string,
  executablePath: string,
  kind = 'opencode'
): RuntimeInstallation {
  return {
    runtimeId,
    kind,
    executablePath,
    version: 'v2.2.7',
    capabilities: {},
    registeredAt: '2026-11-21T00:00:00.000Z'
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('local runtime discovery', () => {
  it('deduplicates realpath aliases, keeps distinct installs, skips project/non-executable entries, and never runs versions', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const firstBin = path.join(root, 'bin one');
    const aliasBin = path.join(root, 'bin-alias');
    const secondBin = path.join(root, 'bin-two');
    const spacesBin = path.join(root, 'bin with spaces');
    executable(path.join(firstBin, 'opencode'));
    mkdirSync(aliasBin, { recursive: true });
    symlinkSync(path.join(firstBin, 'opencode'), path.join(aliasBin, 'opencode'));
    executable(path.join(secondBin, 'opencode'));
    executable(path.join(firstBin, 'codex'));
    writeFileSync(path.join(firstBin, 'claude'), 'not executable\n', { mode: 0o644 });
    mkdirSync(path.join(firstBin, 'pi'), { recursive: true });
    executable(path.join(spacesBin, 'pi'));
    executable(path.join(project, 'bin', 'opencode'));

    const result = await discovery({
      platform: 'linux',
      homeDirectory: home,
      projectDirectory: project,
      env: {
        HOME: home,
        PATH: [
          firstBin,
          aliasBin,
          secondBin,
          'relative-bin',
          spacesBin,
          path.join(project, 'bin')
        ].join(path.delimiter)
      },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {} })
    }).discover();

    expect(result.status).toBe('complete');
    const opencode = result.candidates.filter((candidate) => candidate.kind === 'opencode');
    expect(opencode).toHaveLength(2);
    expect(new Set(opencode.map((candidate) => candidate.executablePath)).size).toBe(2);
    expect(opencode.some((candidate) => candidate.executablePath === path.join(project, 'bin', 'opencode'))).toBe(false);
    expect(result.candidates.find((candidate) => candidate.kind === 'codex')).toMatchObject({
      version: null,
      source: 'path',
      adapter: { status: 'available' }
    });
    expect(result.candidates.find((candidate) => candidate.kind === 'pi')).toMatchObject({
      source: 'path',
      adapter: { status: 'available' }
    });
    expect(result.candidates.find((candidate) => candidate.kind === 'claude')).toBeUndefined();
    for (const candidate of result.candidates) {
      expect(candidate.version).toBeNull();
      expect(candidate.adapter.status).toBe('available');
    }
  });

  it('uses the bounded login-shell fallback only for missing names and preserves file candidates on failure', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const shellBin = path.join(root, 'shell-bin');
    executable(path.join(bin, 'opencode'));
    executable(path.join(shellBin, 'codex'));
    const resolver = vi.fn(async (names: readonly string[]) => ({
      paths: { codex: path.join(shellBin, 'codex') },
      attempted: true,
      ...(names.includes('pi') ? {} : {})
    }));
    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: resolver
    }).discover();
    expect(resolver).toHaveBeenCalledTimes(1);
    const expectedMissing = listOarRuntimeCatalog()
      .flatMap((entry) => entry.commands)
      .filter((command) => command !== 'opencode');
    expect(resolver.mock.calls[0]?.[0]).toEqual(expectedMissing);
    expect(result.candidates.find((candidate) => candidate.kind === 'codex')).toMatchObject({
      source: 'login_shell',
      executablePath: realpathSync(path.join(shellBin, 'codex'))
    });

    const failed = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {}, failed: true, attempted: true })
    }).discover();
    expect(failed.status).toBe('partial');
    expect(failed.reasonCode).toBe('login_shell_unavailable');
    expect(failed.candidates.find((candidate) => candidate.kind === 'opencode')).toBeDefined();

    const thrown = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => {
        throw new Error('shell timed out');
      }
    }).discover();
    expect(thrown.status).toBe('partial');
    expect(thrown.reasonCode).toBe('login_shell_unavailable');
    expect(thrown.candidates.find((candidate) => candidate.kind === 'opencode')).toBeDefined();

    const empty = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: path.join(root, 'empty') },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {}, failed: true, attempted: true })
    }).discover();
    expect(empty.status).toBe('error');
    expect(empty.candidates).toEqual([]);
  });

  it('keeps a PATH miss eligible for the bounded shell when a known location already matched', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const empty = path.join(root, 'empty');
    const common = path.join(root, 'shared-bin');
    const user = path.join(root, 'toolchain');
    mkdirSync(empty, { recursive: true });
    executable(path.join(common, 'opencode'));
    executable(path.join(user, 'opencode'));
    const resolver = vi.fn(async () => ({
      paths: { opencode: path.join(user, 'opencode') },
      attempted: true
    }));
    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: empty },
      knownLocations: [common],
      knownFiles: [],
      loginShellResolver: resolver
    }).discover();
    expect(resolver.mock.calls[0]?.[0]).toContain('opencode');
    const opencode = result.candidates.filter((candidate) => candidate.kind === 'opencode');
    expect(opencode).toHaveLength(2);
    expect(opencode.map((candidate) => candidate.source).sort()).toEqual([
      'known_location',
      'login_shell'
    ]);
  });

  it('does not query the shell for a command already found on PATH', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const common = path.join(root, 'shared-bin');
    for (const command of listOarRuntimeCatalog().flatMap((entry) => entry.commands)) {
      executable(path.join(bin, command));
      executable(path.join(common, command));
    }
    const resolver = vi.fn(async () => ({ paths: {}, attempted: true }));
    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [common],
      knownFiles: [],
      loginShellResolver: resolver
    }).discover();
    expect(resolver).not.toHaveBeenCalled();
    expect(result.status).toBe('complete');
  });

  it('does not let a macOS app-bundle hit suppress the bounded shell lookup', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const empty = path.join(root, 'empty');
    const bundle = path.join(root, 'ChatGPT.app', 'Contents', 'Resources', 'codex');
    const user = path.join(root, 'toolchain');
    mkdirSync(empty, { recursive: true });
    executable(bundle);
    executable(path.join(user, 'codex'));
    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: empty },
      knownLocations: [],
      knownFiles: [{ path: bundle, kind: 'codex', source: 'mac_app_bundle' }],
      loginShellResolver: async () => ({
        paths: { codex: path.join(user, 'codex') },
        attempted: true
      })
    }).discover();
    const codex = result.candidates.filter((candidate) => candidate.kind === 'codex');
    expect(codex).toHaveLength(2);
    expect(codex.map((candidate) => candidate.source).sort()).toEqual([
      'login_shell',
      'mac_app_bundle'
    ]);
  });

  it('links only an unambiguous registered installation and keeps distinct legacy ids separate', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    executable(path.join(bin, 'opencode'));
    const baseOptions = {
      platform: 'linux' as const,
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {} })
    };
    const initial = await discovery(baseOptions).discover();
    const candidate = initial.candidates.find((item) => item.kind === 'opencode');
    expect(candidate).toBeDefined();

    const one = await discovery({
      ...baseOptions,
      registeredInstallations: () => [
        installation('11111111-1111-4111-8111-111111111111', candidate!.executablePath)
      ]
    }).discover();
    expect(one.candidates.find((item) => item.kind === 'opencode')?.linkedRuntimeId).toBe(
      '11111111-1111-4111-8111-111111111111'
    );

    const two = await discovery({
      ...baseOptions,
      registeredInstallations: () => [
        installation('11111111-1111-4111-8111-111111111111', candidate!.executablePath),
        installation('22222222-2222-4222-8222-222222222222', candidate!.executablePath)
      ]
    }).discover();
    expect(two.candidates.find((item) => item.kind === 'opencode')?.linkedRuntimeId).toBeUndefined();
  });

  it('does not treat HOME as a project and requires exec access for the current user', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const app = path.join(root, 'app');
    const project = path.join(home, 'project');
    const first = path.join(home, '.opencode', 'bin');
    const second = path.join(root, 'second');
    const links = path.join(root, 'aliases');
    const projectBin = path.join(project, 'bin');
    for (const directory of [home, app, projectBin, first, second, links]) {
      mkdirSync(directory, { recursive: true });
    }
    for (const directory of [first, second, projectBin]) {
      executable(path.join(directory, 'opencode'));
    }
    symlinkSync(path.join(first, 'opencode'), path.join(links, 'opencode'));
    writeFileSync(path.join(second, 'pi'), '', { mode: 0o601 });

    const originalCwd = process.cwd();
    const run = async (launch: string, search: readonly string[], projectDirectory?: string) => {
      process.chdir(launch);
      return discovery({
        platform: 'darwin',
        homeDirectory: home,
        env: { HOME: home, PATH: search.join(path.delimiter) },
        ...(projectDirectory === undefined ? {} : { projectDirectory }),
        knownLocations: [],
        knownFiles: [],
        loginShellResolver: async () => ({ paths: {}, attempted: false })
      }).discover();
    };
    try {
      const appLaunch = await run(app, [first, links, second]);
      const homeLaunch = await run(home, [first, links, second]);
      const explicitProject = await run(project, [first, links, second, projectBin], project);

      for (const result of [appLaunch, homeLaunch]) {
        const opencode = result.candidates.filter((candidate) => candidate.kind === 'opencode');
        expect(opencode).toHaveLength(2);
        expect(opencode.some((candidate) => candidate.executablePath === realpathSync(path.join(first, 'opencode')))).toBe(true);
      }
      const explicitOpencode = explicitProject.candidates.filter(
        (candidate) => candidate.kind === 'opencode'
      );
      expect(explicitOpencode).toHaveLength(2);
      expect(explicitOpencode.some((candidate) => candidate.executablePath === realpathSync(path.join(projectBin, 'opencode')))).toBe(false);
      expect(appLaunch.candidates.some((candidate) => candidate.kind === 'pi')).toBe(false);
      expect(homeLaunch.candidates.some((candidate) => candidate.kind === 'pi')).toBe(false);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('refreshes file observations after install, remove, and reinstall', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const file = path.join(bin, 'opencode');
    const options = {
      platform: 'linux' as const,
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {} })
    };
    const local = discovery(options);
    executable(file);
    expect((await local.discover()).candidates.some((item) => item.kind === 'opencode')).toBe(true);
    unlinkSync(file);
    expect((await local.discover()).candidates.some((item) => item.kind === 'opencode')).toBe(false);
    executable(file);
    expect((await local.discover()).candidates.some((item) => item.kind === 'opencode')).toBe(true);
  });

  it('caches the login-shell result without caching file observations', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    executable(path.join(bin, 'opencode'));
    const resolver = vi.fn(async () => ({ paths: {}, attempted: true }));
    const options = {
      platform: 'linux' as const,
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: resolver,
      loginShellCacheTtlMs: 60_000
    };
    const cached = discovery(options);
    await cached.discover();
    await cached.discover();
    expect(resolver).toHaveBeenCalledTimes(1);

    const uncached = discovery({ ...options, loginShellCacheTtlMs: 0 });
    await uncached.discover();
    await uncached.discover();
    expect(resolver).toHaveBeenCalledTimes(3);
  });

  it('re-probes an explicit same-path registration and preserves the id and legacy row on failure', async () => {
    const db = new Database(':memory:');
    for (const migration of runtimeMigrations) {
      for (const statement of migration.statements) db.exec(statement);
    }
    const versions = ['v2.2.7', 'v2.3.2'];
    let failing = false;
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      probeVersion: async () => {
        if (failing) throw new Error('missing');
        return versions.shift() ?? 'v2.3.2';
      },
      idFactory: () => '33333333-3333-4333-8333-333333333333',
      clock: () => '2026-11-21T00:00:00.000Z'
    });
    const first = await runtime.installations.register({ executablePath: '/tmp/opencode' });
    const second = await runtime.installations.register({ executablePath: '/tmp/opencode' });
    expect(second.runtimeId).toBe(first.runtimeId);
    expect(second.version).toBe('v2.3.2');
    expect(second.registeredAt).toBe(first.registeredAt);

    failing = true;
    await expect(
      runtime.installations.register({ executablePath: '/tmp/opencode' })
    ).rejects.toMatchObject({ reasonCode: 'installation_probe_failed' });
    const list = await runtime.installations.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      runtimeId: first.runtimeId,
      executablePath: '/tmp/opencode',
      version: 'v2.3.2'
    });
    await runtime.close();
    db.close();
  });

  it('passively discovers all 14 OAR CLI runtimes without ever executing a candidate binary', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const sentinel = path.join(root, 'MUST_NOT_EXECUTE');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });

    const catalog = listOarRuntimeCatalog();
    expect(catalog.map((entry) => entry.kind)).toEqual([...OAR_EXECUTABLE_RUNTIME_KINDS]);
    for (const entry of catalog) {
      const target = path.join(bin, entry.primaryCommand);
      writeFileSync(
        target,
        `#!/bin/sh\necho executed > ${JSON.stringify(sentinel)}\nexit 0\n`,
        { mode: 0o755 }
      );
      chmodSync(target, 0o755);
    }

    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {}, attempted: false })
    }).discover();

    expect(result.status).toBe('complete');
    const discoveredKinds = new Set(result.candidates.map((candidate) => candidate.kind));
    for (const kind of OAR_EXECUTABLE_RUNTIME_KINDS) {
      expect(discoveredKinds.has(kind)).toBe(true);
    }
    for (const candidate of result.candidates) {
      expect(candidate.version).toBeNull();
      expect(candidate.adapter.status).toBe('available');
    }
    expect(() => realpathSync(sentinel)).toThrow();
  });

  it('passively scans Claude Desktop cached bundles on macOS without executing binaries', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const emptyBin = path.join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const cachedClaude = path.join(
      home,
      'Library',
      'Application Support',
      'Claude',
      'claude-code',
      '2.1.322',
      'build-1',
      'claude.app',
      'Contents',
      'MacOS',
      'claude'
    );
    const sentinel = path.join(root, 'CLAUDE_BUNDLE_RAN');
    mkdirSync(path.dirname(cachedClaude), { recursive: true });
    writeFileSync(
      cachedClaude,
      `#!/bin/sh\necho ran > ${JSON.stringify(sentinel)}\n`,
      { mode: 0o755 }
    );
    chmodSync(cachedClaude, 0o755);

    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: emptyBin },
      knownLocations: [],
      loginShellResolver: async () => ({ paths: {}, attempted: false })
    }).discover();

    const claudeCandidate = result.candidates.find(
      (candidate) =>
        candidate.kind === 'claude' && candidate.executablePath === realpathSync(cachedClaude)
    );
    expect(claudeCandidate).toMatchObject({
      kind: 'claude',
      source: 'mac_app_bundle',
      version: null,
      adapter: { status: 'available' },
      brand: { name: 'Claude Code' }
    });
    expect(claudeCandidate?.suggestedMinVersion).toBeTruthy();
    expect(() => realpathSync(sentinel)).toThrow();
  });

  it('R1-02: projects static brand and suggestedMinVersion on passive discovery candidates without executing binaries', async () => {
    const root = temporaryDirectory();
    const home = path.join(root, 'home');
    const bin = path.join(root, 'bin');
    const sentinel = path.join(root, 'MUST_NOT_RUN');
    mkdirSync(bin, { recursive: true });
    for (const cmd of ['codex', 'claude', 'opencode', 'pi', 'dsh']) {
      const target = path.join(bin, cmd);
      writeFileSync(target, `#!/bin/sh\necho ran > ${JSON.stringify(sentinel)}\n`, { mode: 0o755 });
      chmodSync(target, 0o755);
    }

    const result = await discovery({
      platform: 'darwin',
      homeDirectory: home,
      projectDirectory: path.join(root, 'project'),
      env: { HOME: home, PATH: bin },
      knownLocations: [],
      knownFiles: [],
      loginShellResolver: async () => ({ paths: {}, attempted: false })
    }).discover();

    expect(result.status).toBe('complete');
    for (const kind of ['codex', 'claude', 'opencode', 'pi', 'dsh'] as const) {
      const found = result.candidates.find((item) => item.kind === kind);
      expect(found, `candidate for ${kind}`).toBeDefined();
      expect(found?.version).toBeNull();
      expect(typeof found?.brand?.name).toBe('string');
      expect(found!.brand!.name.length).toBeGreaterThan(0);
    }
    const codexCandidate = result.candidates.find((item) => item.kind === 'codex');
    expect(codexCandidate?.suggestedMinVersion).toBeTruthy();
    expect(() => realpathSync(sentinel)).toThrow();
  });
});

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RuntimeDiscoveryService } from '@sidera/runtime';
import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  createHostRuntimeUpdater,
  sanitizeOutputText,
  sanitizeSubprocessEnv,
  type CommandRunRequest,
  type CommandRunResult
} from '../src/runtime-updater.js';

const tempDirs: string[] = [];
const openApps: SideraApp[] = [];

function tempDir(prefix = 'sidera-runtime-updater-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  chmodSync(filePath, 0o755);
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function inject(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  payload?: unknown,
  options?: {
    readonly headers?: Record<string, string>;
    readonly remoteAddress?: string;
  }
) {
  const headers: Record<string, string> = {
    host: '127.0.0.1',
    ...options?.headers
  };
  if (payload !== undefined && headers['content-type'] === undefined) {
    headers['content-type'] = 'application/json';
  }
  return workbench.app.inject({
    method,
    url,
    headers,
    ...(options?.remoteAddress === undefined ? {} : { remoteAddress: options.remoteAddress }),
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

afterEach(async () => {
  for (const workbench of openApps.splice(0)) {
    await workbench.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtime-updater source resolution, SemVer rules, sanitization & lifecycle', () => {
  it('classifies npm_global (scoped & unscoped), homebrew, uv_tool, native_cli, desktop_app and unknown paths accurately', async () => {
    const sandbox = tempDir();

    // 1. npm_global scoped (@openai/codex) via nvm symlink + bundled bin/npm
    const nvmPrefix = path.join(sandbox, '.nvm', 'versions', 'node', 'v24.19.0');
    const codexPkgDir = path.join(nvmPrefix, 'lib', 'node_modules', '@openai', 'codex');
    const codexRealBin = path.join(codexPkgDir, 'bin', 'codex.js');
    const codexBinLink = path.join(nvmPrefix, 'bin', 'codex');
    writeJson(path.join(codexPkgDir, 'package.json'), { name: '@openai/codex', version: '0.175.0' });
    writeExecutable(codexRealBin, '#!/usr/bin/env node\nconsole.log("codex 0.175.0");\n');
    writeExecutable(path.join(nvmPrefix, 'bin', 'npm'), '#!/bin/sh\nexit 0\n');
    symlinkSync(codexRealBin, codexBinLink);

    // 2. npm_global unscoped (opencode-ai)
    const sysPrefix = path.join(sandbox, 'node-global');
    const ocPkgDir = path.join(sysPrefix, 'lib', 'node_modules', 'opencode-ai');
    const ocNpmExec = path.join(ocPkgDir, 'bin', 'opencode');
    writeJson(path.join(ocPkgDir, 'package.json'), { name: 'opencode-ai', version: '1.19.0' });
    writeExecutable(ocNpmExec, '#!/bin/sh\necho "1.19.0"\n');

    // 3. Homebrew Cellar formula & Caskroom cask
    const brewPrefix = path.join(sandbox, 'opt', 'homebrew');
    const brewFormulaBin = path.join(brewPrefix, 'Cellar', 'opencode', '1.19.2', 'bin', 'opencode');
    const brewFormulaLink = path.join(brewPrefix, 'bin', 'opencode');
    writeExecutable(brewFormulaBin, '#!/bin/sh\necho "1.19.2"\n');
    writeExecutable(path.join(brewPrefix, 'bin', 'brew'), '#!/bin/sh\nexit 0\n');
    symlinkSync(brewFormulaBin, brewFormulaLink);

    const brewCaskBin = path.join(brewPrefix, 'Caskroom', 'codex-cli', '0.174.0', 'codex');
    writeExecutable(brewCaskBin, '#!/bin/sh\necho "0.174.0"\n');

    // 4. Native CLIs: Claude Code versions/<ver>, OpenCode ~/.opencode/bin/opencode (2.x no-downgrade!), Antigravity ~/.local/bin/agy
    const claudeBin = path.join(sandbox, 'home', '.local', 'share', 'claude', 'versions', '2.1.322');
    writeExecutable(claudeBin, '#!/bin/sh\necho "2.1.322"\n');

    const opencodeNativeBin = path.join(sandbox, 'home', '.opencode', 'bin', 'opencode');
    writeExecutable(opencodeNativeBin, '#!/bin/sh\necho "2.4.6"\n');

    const agyBin = path.join(sandbox, 'home', '.local', 'bin', 'agy');
    writeExecutable(agyBin, '#!/bin/sh\necho "1.6.0"\n');

    // 5. Desktop app bundle & /nix/store (managed_externally, zero fetch)
    const desktopCodex = path.join(sandbox, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex');
    writeExecutable(desktopCodex, '#!/bin/sh\necho "0.170.0"\n');

    // 6. Local project node_modules & unknown custom path -> unsupported
    const localProjectDir = path.join(sandbox, 'my-project');
    writeJson(path.join(localProjectDir, 'package.json'), { name: 'my-project', private: true });
    writeJson(path.join(localProjectDir, 'node_modules', 'dsh-cli', 'package.json'), {
      name: 'dsh-cli',
      version: '0.2.2-rc.1'
    });
    const localProjectBin = path.join(localProjectDir, 'node_modules', 'dsh-cli', 'bin', 'dsh');
    writeExecutable(localProjectBin, '#!/bin/sh\necho "0.2.2-rc.1"\n');

    const customBin = path.join(sandbox, 'opt', 'custom', 'bin', 'dsh');
    writeExecutable(customBin, '#!/bin/sh\necho "0.2.2-rc.1"\n');

    // 7. Prerelease npm_global (0.2.2-rc.1 -> 0.2.2-rc.5)
    const dshPrefix = path.join(sandbox, 'dsh-global');
    const dshPkgDir = path.join(dshPrefix, 'lib', 'node_modules', '@sidera-test', 'dsh');
    const dshGlobalBin = path.join(dshPkgDir, 'bin', 'dsh');
    writeJson(path.join(dshPkgDir, 'package.json'), {
      name: '@sidera-test/dsh',
      version: '0.2.2-rc.1'
    });
    writeExecutable(dshGlobalBin, '#!/bin/sh\necho "0.2.2-rc.1"\n');

    // 8. uv tool
    const uvBin = path.join(sandbox, 'uv', 'tools', 'kimi-cli', 'bin', 'kimi');
    writeExecutable(uvBin, '#!/bin/sh\necho "1.0.0"\n');

    const versionsByPath = new Map<string, string>([
      [codexBinLink, 'v0.175.0'],
      [ocNpmExec, 'v1.19.0'],
      [brewFormulaLink, 'v1.19.2'],
      [brewCaskBin, 'v0.174.0'],
      [claudeBin, 'v2.1.322'],
      [opencodeNativeBin, 'v2.4.6'],
      [agyBin, 'v1.6.0'],
      [desktopCodex, 'v0.170.0'],
      [localProjectBin, 'v0.2.2-rc.1'],
      [customBin, 'v0.2.2-rc.1'],
      [dshGlobalBin, 'v0.2.2-rc.1'],
      [uvBin, 'v1.0.0']
    ]);

    const fetchedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes('npmmirror.com/@openai/codex/latest')) {
        return jsonResponse({ version: '0.178.0' });
      }
      if (url.includes('npmmirror.com/opencode-ai/latest')) {
        // Test mirror failure -> npmjs fallback!
        return new Response('mirror down', { status: 503 });
      }
      if (url.includes('npmjs.org/opencode-ai/latest')) {
        return jsonResponse({ version: '1.19.6' });
      }
      if (url.includes('npmmirror.com/@anthropic-ai/claude-code/latest')) {
        return jsonResponse({ version: '2.1.346' });
      }
      if (url.includes('npmmirror.com/@sidera-test/dsh/latest')) {
        return jsonResponse({ version: '0.2.2-rc.5' });
      }
      if (url.includes('formulae.brew.sh/api/formula/opencode.json')) {
        return jsonResponse({ versions: { stable: '1.19.6' } });
      }
      if (url.includes('formulae.brew.sh/api/cask/codex-cli.json')) {
        // Test HTTP failure -> local `brew info --json=v2` fallback!
        return new Response('timeout', { status: 504 });
      }
      if (url.includes('pypi.org/pypi/kimi-cli/json')) {
        return jsonResponse({ info: { version: '1.2.0' } });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const runCommandMock = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      if (req.command.endsWith('brew') && req.args[0] === 'info') {
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          stdout: JSON.stringify({ casks: [{ version: '0.176.0,99' }] }),
          stderr: ''
        };
      }
      throw new Error(`Unexpected command: ${req.command} ${req.args.join(' ')}`);
    });

    const app = await createSideraApp({
      dataDir: tempDir(),
      runtimeProbeVersion: async (execPath) => versionsByPath.get(path.resolve(execPath)) ?? 'v1.0.0'
    });
    openApps.push(app);

    const reg = async (executablePath: string, kind: string) =>
      app.modules.runtime.installations.register({ executablePath, kind });

    const codexNvm = await reg(codexBinLink, 'codex');
    const ocNpm = await reg(ocNpmExec, 'opencode');
    const ocBrew = await reg(brewFormulaLink, 'opencode');
    const codexCask = await reg(brewCaskBin, 'codex');
    const claudeNative = await reg(claudeBin, 'claude');
    const ocNative = await reg(opencodeNativeBin, 'opencode');
    const agyNative = await reg(agyBin, 'antigravity');
    const codexDesktop = await reg(desktopCodex, 'codex');
    const dshLocal = await reg(localProjectBin, 'dsh');
    const dshCustom = await reg(customBin, 'dsh');
    const dshPrerelease = await reg(dshGlobalBin, 'dsh');
    const kimiUv = await reg(uvBin, 'kimi');

    const updater = createHostRuntimeUpdater({
      runtime: app.modules.runtime,
      catalog: app.modules.catalog,
      fetch: fetchMock,
      runCommand: runCommandMock
    });

    try {
      const list = await updater.checkAll();
      expect(list.cached).toBe(false);

      // npm_global scoped
      expect(list.items[codexNvm.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        strategy: 'npm_global',
        packageName: '@openai/codex',
        installedVersion: '0.175.0',
        latestVersion: '0.178.0',
        displayCommand: 'npm install -g @openai/codex@0.178.0'
      });

      // npm_global unscoped via mirror->npmjs fallback
      expect(list.items[ocNpm.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        strategy: 'npm_global',
        packageName: 'opencode-ai',
        latestVersion: '1.19.6',
        displayCommand: 'npm install -g opencode-ai@1.19.6'
      });

      // homebrew formula
      expect(list.items[ocBrew.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        strategy: 'homebrew',
        packageName: 'opencode',
        latestVersion: '1.19.6',
        displayCommand: 'brew upgrade opencode'
      });

      // homebrew cask via `brew info --json=v2` fallback
      expect(list.items[codexCask.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        strategy: 'homebrew',
        packageName: 'codex-cli',
        latestVersion: '0.176.0',
        displayCommand: 'brew upgrade --cask codex-cli'
      });

      // Claude official versions/<ver>
      expect(list.items[claudeNative.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        strategy: 'native_cli',
        packageName: '@anthropic-ai/claude-code',
        latestVersion: '2.1.346',
        displayCommand: 'claude update'
      });

      // OpenCode official 2.4.6 vs npm 1.19.6 -> NEVER downgrade!
      expect(list.items[ocNative.runtimeId]).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: true,
        strategy: 'native_cli',
        latestVersion: null,
        displayCommand: 'opencode upgrade'
      });

      // Antigravity self_managed -> zero network probe
      expect(list.items[agyNative.runtimeId]).toMatchObject({
        status: 'self_managed',
        updateAvailable: false,
        canOneClickUpdate: true,
        strategy: 'native_cli',
        latestVersion: null,
        displayCommand: 'agy update'
      });

      // Desktop app bundle -> managed_externally (zero fetch)
      expect(list.items[codexDesktop.runtimeId]).toMatchObject({
        status: 'managed_externally',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: 'desktop_app',
        latestVersion: null,
        displayCommand: null
      });
      expect(fetchedUrls.some((url) => url.includes('ChatGPT.app'))).toBe(false);

      // Local project node_modules & custom unknown path -> unsupported
      expect(list.items[dshLocal.runtimeId]).toMatchObject({
        status: 'unsupported',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: 'manual',
        displayCommand: null
      });
      expect(list.items[dshCustom.runtimeId]).toMatchObject({
        status: 'unsupported',
        updateAvailable: false,
        canOneClickUpdate: false,
        strategy: 'manual'
      });

      // Prerelease SemVer: 0.2.2-rc.1 -> 0.2.2-rc.5
      expect(list.items[dshPrerelease.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        latestVersion: '0.2.2-rc.5'
      });

      // uv tool
      expect(list.items[kimiUv.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        strategy: 'uv_tool',
        packageName: 'kimi-cli',
        latestVersion: '1.2.0',
        displayCommand: 'uv tool upgrade kimi-cli'
      });

      // Second checkAll hits cache
      const fetchCallsBefore = fetchMock.mock.calls.length;
      const cachedList = await updater.checkAll();
      expect(cachedList.cached).toBe(true);
      expect(fetchMock.mock.calls.length).toBe(fetchCallsBefore);

      // refresh: true bypasses cache
      const refreshedList = await updater.checkAll({ refresh: true });
      expect(refreshedList.cached).toBe(false);
      expect(fetchMock.mock.calls.length).toBeGreaterThan(fetchCallsBefore);
    } finally {
      await updater.close();
    }
  });

  it('sanitizes subprocess env and redacts ANSI + proxy/token secrets from output', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      NVM_DIR: '/tmp/nvm',
      HTTP_PROXY: 'http://alice:super-secret-pass@127.0.0.1:7890',
      HTTPS_PROXY: 'https://127.0.0.1:7890',
      ALL_PROXY: 'socks5h://bob:socks-secret-pass@127.0.0.1:7891',
      NO_PROXY: 'localhost,127.0.0.1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--max-old-space-size=4096',
      BUN_OPTIONS: '--preload /tmp/tap.js',
      CI: 'true',
      MY_API_TOKEN: 'tok_live_987654321'
    };

    const sanitized = sanitizeSubprocessEnv(baseEnv);
    expect(sanitized.HTTP_PROXY).toBe(baseEnv.HTTP_PROXY);
    expect(sanitized.HTTPS_PROXY).toBe(baseEnv.HTTPS_PROXY);
    expect(sanitized.ALL_PROXY).toBe(baseEnv.ALL_PROXY);
    expect(sanitized.NO_PROXY).toBe('localhost,127.0.0.1');
    expect(sanitized.HOME).toBe('/tmp/home');
    expect(sanitized.NVM_DIR).toBe('/tmp/nvm');
    expect(sanitized.NO_COLOR).toBe('1');
    expect(sanitized.NPM_CONFIG_UPDATE_NOTIFIER).toBe('false');
    expect(sanitized.LANG).toBe('en_US.UTF-8');
    expect(sanitized.CLAUDECODE).toBeUndefined();
    expect(sanitized.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(sanitized.NODE_OPTIONS).toBeUndefined();
    expect(sanitized.BUN_OPTIONS).toBeUndefined();
    expect(sanitized.CI).toBeUndefined();

    const noisy =
      '\u001b[32mupdated!\u001b[0m proxy=http://alice:super-secret-pass@127.0.0.1:7890 socks=socks5h://bob:socks-secret-pass@127.0.0.1:7891 leak=socks-secret-pass token=tok_live_987654321';
    const cleaned = sanitizeOutputText(noisy, baseEnv);
    expect(cleaned).not.toContain('\u001b');
    expect(cleaned).not.toContain('super-secret-pass');
    expect(cleaned).not.toContain('socks-secret-pass');
    expect(cleaned).not.toContain('tok_live_987654321');
    expect(cleaned).toContain('updated!');
    expect(cleaned).toContain('socks5h://[redacted]@127.0.0.1:7891');
    expect(cleaned).toContain('[redacted]');
  });

  it('prevents downgrades when local version is higher than npm mirror or stable vs prerelease', async () => {
    const sandbox = tempDir();
    const prefix = path.join(sandbox, 'nvm-node');
    const pkgDir = path.join(prefix, 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
    const piBin = path.join(pkgDir, 'dist', 'cli.js');
    writeJson(path.join(pkgDir, 'package.json'), {
      name: '@earendil-works/pi-coding-agent',
      version: '1.12.0'
    });
    writeExecutable(piBin, '#!/bin/sh\necho "1.12.0"\n');

    const dshPrefix = path.join(sandbox, 'dsh-stable');
    const dshPkgDir = path.join(dshPrefix, 'lib', 'node_modules', 'dsh-pkg');
    const dshBin = path.join(dshPkgDir, 'bin', 'dsh');
    writeJson(path.join(dshPkgDir, 'package.json'), { name: 'dsh-pkg', version: '0.3.0' });
    writeExecutable(dshBin, '#!/bin/sh\necho "0.3.0"\n');

    const app = await createSideraApp({
      dataDir: tempDir(),
      runtimeProbeVersion: async (execPath) =>
        path.resolve(execPath) === path.resolve(piBin) ? 'v1.12.0' : 'v0.3.0'
    });
    openApps.push(app);

    const piInst = await app.modules.runtime.installations.register({
      executablePath: piBin,
      kind: 'pi'
    });
    const dshInst = await app.modules.runtime.installations.register({
      executablePath: dshBin,
      kind: 'dsh'
    });

    const runCommandSpy = vi.fn(async (): Promise<CommandRunResult> => {
      throw new Error('Must not run package manager when already up_to_date or higher than mirror');
    });

    const updater = createHostRuntimeUpdater({
      runtime: app.modules.runtime,
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('pi-coding-agent')) return jsonResponse({ version: '1.10.0' });
        if (url.includes('dsh-pkg')) return jsonResponse({ version: '0.4.0-rc.1' });
        return new Response('missing', { status: 404 });
      }) as typeof globalThis.fetch,
      runCommand: runCommandSpy
    });

    try {
      const piInfo = await updater.checkOne(piInst.runtimeId);
      expect(piInfo).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        installedVersion: '1.12.0',
        latestVersion: '1.12.0'
      });

      const dshInfo = await updater.checkOne(dshInst.runtimeId);
      expect(dshInfo).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        installedVersion: '0.3.0',
        latestVersion: '0.3.0'
      });

      // Direct applyUpdate must NOT blindly run `@latest` and downgrade local 1.12.0 -> 1.10.0 or stable 0.3.0 -> 0.4.0-rc.1
      const piApply = await updater.applyUpdate(piInst.runtimeId);
      expect(piApply).toMatchObject({
        runtimeId: piInst.runtimeId,
        updatedRuntimeId: piInst.runtimeId,
        previousVersion: 'v1.12.0',
        currentVersion: 'v1.12.0',
        latestVersion: '1.12.0',
        updated: false,
        status: 'up_to_date'
      });

      const dshApply = await updater.applyUpdate(dshInst.runtimeId);
      expect(dshApply).toMatchObject({
        runtimeId: dshInst.runtimeId,
        updatedRuntimeId: dshInst.runtimeId,
        previousVersion: 'v0.3.0',
        currentVersion: 'v0.3.0',
        latestVersion: '0.3.0',
        updated: false,
        status: 'up_to_date'
      });

      expect(runCommandSpy).not.toHaveBeenCalled();
    } finally {
      await updater.close();
    }
  });
});

describe('runtime update HTTP routes & end-to-end upgrade flows', () => {
  it('performs real sandbox in-place npm_global upgrade (1.7.0 -> 1.10.0), cleans stale temp dirs, and updates GET /api/runtimes', async () => {
    const sandbox = tempDir();
    const prefix = path.join(sandbox, 'nvm-node');
    const pkgDir = path.join(prefix, 'lib', 'node_modules', '@openai', 'codex');
    const versionFile = path.join(pkgDir, 'version.txt');
    const codexBin = path.join(pkgDir, 'bin', 'codex.js');
    const npmScript = path.join(prefix, 'bin', 'npm');

    writeJson(path.join(pkgDir, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
    writeFileSync(versionFile, 'v1.7.0', 'utf8');
    writeExecutable(codexBin, '#!/bin/sh\necho "codex"\n');

    // Stale interrupted npm staging directory (>60s old) + fresh temp dir (<60s old)
    const staleTemp = path.join(prefix, 'lib', 'node_modules', '@openai', '.codex-stale123');
    const freshTemp = path.join(prefix, 'lib', 'node_modules', '@openai', '.codex-fresh999');
    mkdirSync(staleTemp, { recursive: true });
    mkdirSync(freshTemp, { recursive: true });
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(staleTemp, oldTime, oldTime);

    // Real fake npm Node script inside sandbox (zero side effects on host binaries!)
    writeExecutable(
      npmScript,
      `#!${process.execPath}
const { writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const spec = args.at(-1) || '';
const versionMatch = /@(\\d+\\.\\d+\\.\\d+)$/.exec(spec);
const nextVer = versionMatch ? versionMatch[1] : '1.10.0';
writeFileSync(${JSON.stringify(versionFile)}, 'v' + nextVer, 'utf8');
console.log('\\u001b[32m+ ' + spec + '\\u001b[0m');
`
    );

    const codexHome = path.join(sandbox, 'codex-home');
    mkdirSync(path.join(codexHome, 'packages', 'app-server-daemon'), { recursive: true });
    const daemonMarker = path.join(codexHome, 'daemon-updated.txt');
    writeExecutable(
      codexBin,
      `#!${process.execPath}
const { writeFileSync } = require('node:fs');
if (process.argv[2] === 'app-server' && process.argv[3] === 'daemon') {
  writeFileSync(${JSON.stringify(daemonMarker)}, 'ok', 'utf8');
  console.log('daemon updated');
}
`
    );

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates: [
            {
              kind: 'codex',
              executablePath: codexBin,
              observedPath: codexBin,
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            }
          ]
        };
      }
    };

    const { readFileSync } = await import('node:fs');
    const dataDir = tempDir();
    let updaterRef: ReturnType<typeof createHostRuntimeUpdater> | undefined;
    const appRef = await createSideraApp({
      dataDir,
      runtimeDiscovery: discovery,
      runtimeCodexHomeDirectory: codexHome,
      runtimeProbeVersion: async (execPath) => {
        if (path.resolve(execPath) === path.resolve(codexBin)) {
          return readFileSync(versionFile, 'utf8').trim();
        }
        return 'v1.0.0';
      },
      runtimeUpdater: {
        checkAll: (opts) => updaterRef!.checkAll(opts),
        checkOne: (id, opts) => updaterRef!.checkOne(id, opts),
        applyUpdate: (id, opts) => updaterRef!.applyUpdate(id, opts),
        close: () => updaterRef?.close() ?? Promise.resolve()
      }
    });
    openApps.push(appRef);

    updaterRef = createHostRuntimeUpdater({
      runtime: appRef.modules.runtime,
      catalog: appRef.modules.catalog,
      homeDir: sandbox,
      codexHomeDirectory: codexHome,
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes('@openai/codex/latest')) {
          return jsonResponse({ version: '1.10.0' });
        }
        return new Response('missing', { status: 404 });
      }) as typeof globalThis.fetch
    });

    const codex = await appRef.modules.runtime.installations.register({
      executablePath: codexBin,
      kind: 'codex'
    });
    expect(codex.version).toBe('v1.7.0');

    // Validation gates
    expect((await inject(appRef, 'GET', '/api/runtimes/updates?extra=1')).statusCode).toBe(400);
    expect((await inject(appRef, 'GET', '/api/runtimes/updates?refresh=maybe')).statusCode).toBe(400);
    expect(
      (await inject(appRef, 'GET', `/api/runtimes/${codex.runtimeId}/update?unknown=1`)).statusCode
    ).toBe(400);
    expect((await inject(appRef, 'GET', `/api/runtimes/${randomUUID()}/update`)).statusCode).toBe(
      404
    );
    expect(
      (await inject(appRef, 'POST', `/api/runtimes/${codex.runtimeId}/update`, { extra: true }))
        .statusCode
    ).toBe(400);
    expect(
      (await inject(appRef, 'POST', `/api/runtimes/${codex.runtimeId}/update`, { force: 'yes' }))
        .statusCode
    ).toBe(400);

    // Non-loopback request rejected with 403
    const nonLoopback = await inject(
      appRef,
      'POST',
      `/api/runtimes/${codex.runtimeId}/update`,
      {},
      { remoteAddress: '203.0.113.5' }
    );
    expect(nonLoopback.statusCode).toBe(403);

    // Check updates detects v1.10.0
    const checkRes = await inject(appRef, 'GET', '/api/runtimes/updates');
    expect(checkRes.statusCode).toBe(200);
    expect(checkRes.json().data.items[codex.runtimeId]).toMatchObject({
      status: 'update_available',
      latestVersion: '1.10.0',
      updateAvailable: true
    });

    // Apply one-click update
    const updateRes = await inject(appRef, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    expect(updateRes.statusCode).toBe(200);
    const updateBody = updateRes.json().data;
    expect(updateBody).toMatchObject({
      runtimeId: codex.runtimeId,
      updatedRuntimeId: codex.runtimeId,
      previousVersion: 'v1.7.0',
      currentVersion: 'v1.10.0',
      latestVersion: '1.10.0',
      updated: true,
      status: 'up_to_date',
      strategy: 'npm_global',
      displayCommand: 'npm install -g @openai/codex@1.10.0',
      preferenceMigrated: false,
      migratedRuntimeConfigIds: []
    });
    expect(updateBody.outputSummary).not.toContain('\u001b');
    expect(updateBody.outputSummary).toContain('+ @openai/codex@1.10.0');
    expect(updateBody.outputSummary).toContain('[codex daemon] 已协同更新');

    // Stale >60s npm temp dir cleaned, fresh temp dir kept
    expect(existsSync(staleTemp)).toBe(false);
    expect(existsSync(freshTemp)).toBe(true);
    expect(existsSync(daemonMarker)).toBe(true);

    // Authoritative GET /api/runtimes and GET /api/runtimes/updates reflect v1.10.0 & up_to_date
    const listRes = await inject(appRef, 'GET', '/api/runtimes');
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().data[0].version).toBe('v1.10.0');

    const postCheckRes = await inject(appRef, 'GET', '/api/runtimes/updates');
    expect(postCheckRes.statusCode).toBe(200);
    expect(postCheckRes.json().data.items[codex.runtimeId]).toMatchObject({
      status: 'up_to_date',
      updateAvailable: false,
      installedVersion: '1.10.0'
    });
  });

  it('migrates versioned paths (claude versions/2.1.322 -> 2.1.346), brand preferences, and non-archived RuntimeConfigs', async () => {
    const sandbox = tempDir();
    const versionsDir = path.join(sandbox, '.local', 'share', 'claude', 'versions');
    const oldBin = path.join(versionsDir, '2.1.322');
    const newBin = path.join(versionsDir, '2.1.346');

    writeExecutable(
      oldBin,
      `#!${process.execPath}
const { writeFileSync, chmodSync } = require('node:fs');
if (process.argv[2] === 'update') {
  writeFileSync(${JSON.stringify(newBin)}, '#!/bin/sh\\necho "2.1.346"\\n', 'utf8');
  chmodSync(${JSON.stringify(newBin)}, 0o755);
  console.log('Successfully updated Claude Code to 2.1.346');
}
`
    );

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        const candidates = [
          {
            kind: 'claude',
            executablePath: oldBin,
            observedPath: oldBin,
            source: 'known_location' as const,
            version: null,
            adapter: { status: 'available' as const, reasonCode: 'claude_adapter' }
          }
        ];
        if (existsSync(newBin)) {
          candidates.push({
            kind: 'claude',
            executablePath: newBin,
            observedPath: newBin,
            source: 'known_location' as const,
            version: null,
            adapter: { status: 'available' as const, reasonCode: 'claude_adapter' }
          });
        }
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates
        };
      }
    };

    let updaterRef: ReturnType<typeof createHostRuntimeUpdater> | undefined;
    const workbench = await createSideraApp({
      dataDir: tempDir(),
      runtimeDiscovery: discovery,
      runtimeProbeVersion: async (execPath) =>
        path.resolve(execPath) === path.resolve(newBin) ? 'v2.1.346' : 'v2.1.322',
      runtimeUpdater: {
        checkAll: (opts) => updaterRef!.checkAll(opts),
        checkOne: (id, opts) => updaterRef!.checkOne(id, opts),
        applyUpdate: (id, opts) => updaterRef!.applyUpdate(id, opts),
        close: () => updaterRef?.close() ?? Promise.resolve()
      }
    });
    openApps.push(workbench);

    updaterRef = createHostRuntimeUpdater({
      runtime: workbench.modules.runtime,
      catalog: workbench.modules.catalog,
      homeDir: sandbox,
      codexHomeDirectory: path.join(sandbox, 'codex-home'),
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes('@anthropic-ai/claude-code/latest')) {
          return jsonResponse({ version: '2.1.346' });
        }
        return new Response('missing', { status: 404 });
      }) as typeof globalThis.fetch
    });

    const oldInstall = await workbench.modules.runtime.installations.register({
      executablePath: oldBin,
      kind: 'claude'
    });
    await workbench.modules.runtime.installations.setPreferred('claude', oldInstall.runtimeId);

    const activeConfig = await workbench.modules.catalog.service.createRuntimeConfig({
      name: 'Claude Active Config',
      runtimeId: oldInstall.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });
    const archivedConfig = await workbench.modules.catalog.service.createRuntimeConfig({
      name: 'Claude Archived Config',
      runtimeId: oldInstall.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });
    await workbench.modules.catalog.service.archiveRuntimeConfig(
      archivedConfig.runtimeConfigId,
      archivedConfig.revision
    );

    const res = await inject(workbench, 'POST', `/api/runtimes/${oldInstall.runtimeId}/update`, {});
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.runtimeId).toBe(oldInstall.runtimeId);
    expect(data.updatedRuntimeId).not.toBe(oldInstall.runtimeId);
    expect(data.installation.executablePath).toBe(newBin);
    expect(data.previousVersion).toBe('v2.1.322');
    expect(data.currentVersion).toBe('v2.1.346');
    expect(data.updated).toBe(true);
    expect(data.status).toBe('up_to_date');
    expect(data.preferenceMigrated).toBe(true);
    expect(data.migratedRuntimeConfigIds).toEqual([activeConfig.runtimeConfigId]);

    const prefs = await workbench.modules.runtime.installations.getPreferences();
    expect(prefs.claude).toBe(data.updatedRuntimeId);

    const updatedActiveCfg = await workbench.modules.catalog.service.getRuntimeConfig({
      runtimeConfigId: activeConfig.runtimeConfigId
    });
    expect(updatedActiveCfg.runtimeId).toBe(data.updatedRuntimeId);

    const untouchedArchivedCfg = await workbench.modules.catalog.service.getRuntimeConfig({
      runtimeConfigId: archivedConfig.runtimeConfigId
    });
    expect(untouchedArchivedCfg.runtimeId).toBe(oldInstall.runtimeId);
  });

  it('enforces concurrent lock (409), active-execution safety gate (409 + force override), desktop_app rejection (409), and 502/504 errors', async () => {
    const sandbox = tempDir();
    const prefix = path.join(sandbox, 'nvm-node');
    const pkgDir = path.join(prefix, 'lib', 'node_modules', '@openai', 'codex');
    const codexBin = path.join(pkgDir, 'bin', 'codex.js');
    writeJson(path.join(pkgDir, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
    writeExecutable(codexBin, '#!/bin/sh\necho "1.7.0"\n');

    const desktopCodex = path.join(sandbox, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex');
    writeExecutable(desktopCodex, '#!/bin/sh\necho "1.7.0"\n');

    let releaseCommand!: () => void;
    let commandMode: 'hold' | 'fail' | 'timeout' | 'ok' = 'hold';
    let onCommandStart: (() => void) | undefined;

    const runCommandMock = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      onCommandStart?.();
      if (commandMode === 'hold') {
        await new Promise<void>((resolve) => {
          releaseCommand = resolve;
        });
        return { exitCode: 0, signal: null, timedOut: false, stdout: 'done', stderr: '' };
      }
      if (commandMode === 'fail') {
        return {
          exitCode: 1,
          signal: null,
          timedOut: false,
          stdout: '',
          stderr: `EACCES http://user:secret-pass@127.0.0.1:7890 failed ${req.args.join(' ')}`
        };
      }
      if (commandMode === 'timeout') {
        return { exitCode: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: '' };
      }
      return { exitCode: 0, signal: null, timedOut: false, stdout: 'upgraded ok', stderr: '' };
    });

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates: [
            {
              kind: 'codex',
              executablePath: codexBin,
              observedPath: codexBin,
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            },
            {
              kind: 'codex',
              executablePath: desktopCodex,
              observedPath: desktopCodex,
              source: 'known_location',
              version: null,
              adapter: { status: 'available', reasonCode: 'codex_adapter' }
            }
          ]
        };
      }
    };

    let updaterRef: ReturnType<typeof createHostRuntimeUpdater> | undefined;
    const workbench = await createSideraApp({
      dataDir: tempDir(),
      runtimeDiscovery: discovery,
      runtimeCodexHomeDirectory: path.join(sandbox, 'codex-home'),
      runtimeProbeVersion: async () => 'v1.7.0',
      runtimeUpdater: {
        checkAll: (opts) => updaterRef!.checkAll(opts),
        checkOne: (id, opts) => updaterRef!.checkOne(id, opts),
        applyUpdate: (id, opts) => updaterRef!.applyUpdate(id, opts),
        close: () => updaterRef?.close() ?? Promise.resolve()
      }
    });
    openApps.push(workbench);

    updaterRef = createHostRuntimeUpdater({
      runtime: workbench.modules.runtime,
      catalog: workbench.modules.catalog,
      homeDir: sandbox,
      codexHomeDirectory: path.join(sandbox, 'codex-home'),
      fetch: (async () => jsonResponse({ version: '1.10.0' })) as typeof globalThis.fetch,
      runCommand: runCommandMock
    });

    const codex = await workbench.modules.runtime.installations.register({
      executablePath: codexBin,
      kind: 'codex'
    });
    const desktop = await workbench.modules.runtime.installations.register({
      executablePath: desktopCodex,
      kind: 'codex'
    });

    // 1. Desktop app rejected with 409 runtime_update_unsupported
    const desktopRes = await inject(
      workbench,
      'POST',
      `/api/runtimes/${desktop.runtimeId}/update`,
      {}
    );
    expect(desktopRes.statusCode).toBe(409);
    expect(desktopRes.json().error).toBe('runtime_update_unsupported');

    // 2. Concurrent lock returns 409 runtime_update_in_progress
    const startedPromise = new Promise<void>((resolve) => {
      onCommandStart = resolve;
    });
    const firstReq = inject(workbench, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    await startedPromise;
    const secondReq = await inject(workbench, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    expect(secondReq.statusCode).toBe(409);
    expect(secondReq.json().error).toBe('runtime_update_in_progress');
    releaseCommand();
    expect((await firstReq).statusCode).toBe(200);

    // 3. Active execution safety gate: 409 runtime_busy_active_executions unless force: true
    onCommandStart = undefined;
    commandMode = 'ok';
    const activeExecId = randomUUID();
    const nowIso = new Date().toISOString();
    workbench.database.db
      .prepare(
        `INSERT INTO runtime_executions
         (execution_id, operation_id, runtime_id, scope_id, native_session_id, state,
          requested_model_json, reported_model_json, last_event_sequence, claim_active,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ses_busy', 'running', ?, NULL, 0, 1, ?, ?)`
      )
      .run(
        activeExecId,
        randomUUID(),
        codex.runtimeId,
        randomUUID(),
        JSON.stringify({ providerId: 'openai', modelId: 'gpt-5.4' }),
        nowIso,
        nowIso
      );

    const busyRes = await inject(workbench, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    expect(busyRes.statusCode).toBe(409);
    expect(busyRes.json().error).toBe('runtime_busy_active_executions');

    const forceRes = await inject(workbench, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {
      force: true
    });
    expect(forceRes.statusCode).toBe(200);

    // Clear active execution
    workbench.database.db
      .prepare(`UPDATE runtime_executions SET claim_active = 0, state = 'succeeded' WHERE execution_id = ?`)
      .run(activeExecId);

    // 4. Non-zero exit -> 502 runtime_update_failed (no secret leakage)
    commandMode = 'fail';
    const failRes = await inject(workbench, 'POST', `/api/runtimes/${codex.runtimeId}/update`, {});
    expect(failRes.statusCode).toBe(502);
    expect(failRes.json().error).toBe('runtime_update_failed');
    expect(failRes.json().message).not.toContain('secret-pass');
    expect(failRes.json().message).toContain('npm install -g @openai/codex@1.10.0');

    // 5. Timeout -> 504 runtime_update_timeout
    commandMode = 'timeout';
    const timeoutRes = await inject(
      workbench,
      'POST',
      `/api/runtimes/${codex.runtimeId}/update`,
      {}
    );
    expect(timeoutRes.statusCode).toBe(504);
    expect(timeoutRes.json().error).toBe('runtime_update_timeout');
  });

  it('migrates versioned paths across symlinked parent directories (e.g. macOS /tmp vs /private/tmp) and falls back from empty CODEX_HOME', async () => {
    const sandbox = tempDir();
    const realRoot = path.join(sandbox, 'real-home');
    const linkRoot = path.join(sandbox, 'link-home');
    const realVersionsDir = path.join(realRoot, '.local', 'share', 'claude', 'versions');
    mkdirSync(realVersionsDir, { recursive: true });
    symlinkSync(realRoot, linkRoot);

    const oldViaLink = path.join(linkRoot, '.local', 'share', 'claude', 'versions', '2.1.322');
    const oldReal = path.join(realVersionsDir, '2.1.322');
    const newReal = path.join(realVersionsDir, '2.1.346');

    writeExecutable(
      oldReal,
      `#!${process.execPath}
const { writeFileSync, chmodSync } = require('node:fs');
if (process.argv[2] === 'update') {
  writeFileSync(${JSON.stringify(newReal)}, '#!/bin/sh\\necho "2.1.346"\\n', 'utf8');
  chmodSync(${JSON.stringify(newReal)}, 0o755);
  console.log('Updated across symlinked parent');
}
`
    );

    const discovery: RuntimeDiscoveryService = {
      async discover() {
        const candidates = [];
        if (existsSync(newReal)) {
          candidates.push({
            kind: 'claude',
            executablePath: newReal,
            observedPath: newReal,
            source: 'known_location' as const,
            version: null,
            adapter: { status: 'available' as const, reasonCode: 'claude_adapter' }
          });
        }
        return {
          observedAt: new Date().toISOString(),
          status: 'complete',
          candidates
        };
      }
    };

    const workbench = await createSideraApp({
      dataDir: tempDir(),
      runtimeDiscovery: discovery,
      runtimeProbeVersion: async (execPath) => {
        if (path.basename(execPath) === 'codex.js') return 'v1.7.0';
        return path.basename(execPath) === '2.1.346' ? 'v2.1.346' : 'v2.1.322';
      }
    });
    openApps.push(workbench);

    // Register via symlinked parent path while syncDiscovered emits canonical realpath
    const oldInstall = await workbench.modules.runtime.installations.register({
      executablePath: oldViaLink,
      kind: 'claude'
    });
    await workbench.modules.runtime.installations.setPreferred('claude', oldInstall.runtimeId);

    const cfg = await workbench.modules.catalog.service.createRuntimeConfig({
      name: 'Symlink Claude Config',
      runtimeId: oldInstall.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' }
    });

    const updater = createHostRuntimeUpdater({
      runtime: workbench.modules.runtime,
      catalog: workbench.modules.catalog,
      homeDir: realRoot,
      env: { ...process.env, CODEX_HOME: '   ' },
      fetch: (async (input: string | URL | Request) => {
        if (String(input).includes('@anthropic-ai/claude-code/latest')) {
          return jsonResponse({ version: '2.1.346' });
        }
        if (String(input).includes('@openai/codex/latest')) {
          return jsonResponse({ version: '1.10.0' });
        }
        return new Response('missing', { status: 404 });
      }) as typeof globalThis.fetch
    });

    try {
      const result = await updater.applyUpdate(oldInstall.runtimeId);
      expect(result.updated).toBe(true);
      expect(result.updatedRuntimeId).not.toBe(oldInstall.runtimeId);
      expect(result.currentVersion).toBe('v2.1.346');
      expect(result.preferenceMigrated).toBe(true);
      expect(result.migratedRuntimeConfigIds).toEqual([cfg.runtimeConfigId]);

      // Empty/whitespace CODEX_HOME must fall back to <homeDir>/.codex for daemon co-update
      const codexPrefix = path.join(sandbox, 'codex-prefix');
      const codexPkgDir = path.join(codexPrefix, 'lib', 'node_modules', '@openai', 'codex');
      const codexExec = path.join(codexPkgDir, 'bin', 'codex.js');
      const codexNpm = path.join(codexPrefix, 'bin', 'npm');
      const daemonDir = path.join(realRoot, '.codex', 'packages', 'app-server-daemon');
      const daemonHitFile = path.join(realRoot, '.codex', 'daemon-hit.txt');
      mkdirSync(daemonDir, { recursive: true });
      writeJson(path.join(codexPkgDir, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
      writeExecutable(codexNpm, '#!/bin/sh\necho "+ @openai/codex@1.10.0"\n');
      writeExecutable(
        codexExec,
        `#!${process.execPath}
const { writeFileSync } = require('node:fs');
if (process.argv[2] === 'app-server' && process.argv[3] === 'daemon') {
  writeFileSync(${JSON.stringify(daemonHitFile)}, 'hit', 'utf8');
  console.log('daemon synced');
}
`
      );
      const codexInst = await workbench.modules.runtime.installations.register({
        executablePath: codexExec,
        kind: 'codex'
      });
      const codexResult = await updater.applyUpdate(codexInst.runtimeId);
      expect(existsSync(daemonHitFile)).toBe(true);
      expect(codexResult.outputSummary).toContain('[codex daemon] 已协同更新');
    } finally {
      await updater.close();
    }
  });

  it('suppresses stale updateAvailable/canOneClickUpdate and short-circuits applyUpdate for older siblings in the same versionedOriginFamily (DEF-01)', async () => {
    const sandbox = tempDir();

    // 1. Claude versions/2.1.322 (older) + versions/2.1.346 (newer)
    const claudeVersions = path.join(sandbox, 'home', '.local', 'share', 'claude', 'versions');
    const claudeOldBin = path.join(claudeVersions, '2.1.322');
    const claudeNewBin = path.join(claudeVersions, '2.1.346');
    writeExecutable(claudeOldBin, '#!/bin/sh\necho "2.1.322"\n');
    writeExecutable(claudeNewBin, '#!/bin/sh\necho "2.1.346"\n');

    // 2. Homebrew Cellar/pi/1.8.0 (older) + Cellar/pi/1.9.0 (newer)
    const brewPrefix = path.join(sandbox, 'opt', 'homebrew');
    const piOldBin = path.join(brewPrefix, 'Cellar', 'pi', '1.8.0', 'bin', 'pi');
    const piNewBin = path.join(brewPrefix, 'Cellar', 'pi', '1.9.0', 'bin', 'pi');
    writeExecutable(piOldBin, '#!/bin/sh\necho "1.8.0"\n');
    writeExecutable(piNewBin, '#!/bin/sh\necho "1.9.0"\n');
    writeExecutable(path.join(brewPrefix, 'bin', 'brew'), '#!/bin/sh\nexit 0\n');

    // 3. Separate nvm Node prefixes must NOT suppress each other (/versions/node/<ver> is not a CLI versioned family)
    const nvm22Prefix = path.join(sandbox, '.nvm', 'versions', 'node', 'v22.0.0');
    const nvm24Prefix = path.join(sandbox, '.nvm', 'versions', 'node', 'v24.0.0');
    const codex22Pkg = path.join(nvm22Prefix, 'lib', 'node_modules', '@openai', 'codex');
    const codex24Pkg = path.join(nvm24Prefix, 'lib', 'node_modules', '@openai', 'codex');
    const codex22Bin = path.join(codex22Pkg, 'bin', 'codex.js');
    const codex24Bin = path.join(codex24Pkg, 'bin', 'codex.js');
    writeJson(path.join(codex22Pkg, 'package.json'), { name: '@openai/codex', version: '1.7.0' });
    writeJson(path.join(codex24Pkg, 'package.json'), { name: '@openai/codex', version: '1.10.0' });
    writeExecutable(codex22Bin, '#!/bin/sh\necho "1.7.0"\n');
    writeExecutable(codex24Bin, '#!/bin/sh\necho "1.10.0"\n');

    const versionMap = new Map<string, string>([
      [path.resolve(claudeOldBin), 'v2.1.322'],
      [path.resolve(claudeNewBin), 'v2.1.346'],
      [path.resolve(piOldBin), 'v1.8.0'],
      [path.resolve(piNewBin), 'v1.9.0'],
      [path.resolve(codex22Bin), 'v1.7.0'],
      [path.resolve(codex24Bin), 'v1.10.0']
    ]);

    const workbench = await createSideraApp({
      dataDir: tempDir(),
      runtimeProbeVersion: async (execPath) => versionMap.get(path.resolve(execPath)) ?? 'v1.0.0'
    });
    openApps.push(workbench);

    let claudeUpstream = '2.1.346';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('@anthropic-ai/claude-code/latest')) {
        return jsonResponse({ version: claudeUpstream });
      }
      if (url.includes('formulae.brew.sh/api/formula/pi.json')) {
        return jsonResponse({ versions: { stable: '1.9.0' } });
      }
      if (url.includes('@openai/codex/latest')) {
        return jsonResponse({ version: '1.10.0' });
      }
      return new Response('missing', { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    const runCommandSpy = vi.fn(async (): Promise<CommandRunResult> => {
      throw new Error('Must not execute upgrade command for superseded versioned snapshot');
    });

    const updater = createHostRuntimeUpdater({
      runtime: workbench.modules.runtime,
      catalog: workbench.modules.catalog,
      fetch: fetchMock,
      runCommand: runCommandSpy
    });

    try {
      // Register old Claude first and warm cache as update_available
      const claudeOld = await workbench.modules.runtime.installations.register({
        executablePath: claudeOldBin,
        kind: 'claude'
      });
      const initialOld = await updater.checkOne(claudeOld.runtimeId);
      expect(initialOld.updateAvailable).toBe(true);
      expect(initialOld.status).toBe('update_available');

      // Now register newer siblings in the same versioned families + two separate nvm installs
      const claudeNew = await workbench.modules.runtime.installations.register({
        executablePath: claudeNewBin,
        kind: 'claude'
      });
      const piOld = await workbench.modules.runtime.installations.register({
        executablePath: piOldBin,
        kind: 'pi'
      });
      const piNew = await workbench.modules.runtime.installations.register({
        executablePath: piNewBin,
        kind: 'pi'
      });
      const codex22 = await workbench.modules.runtime.installations.register({
        executablePath: codex22Bin,
        kind: 'codex'
      });
      const codex24 = await workbench.modules.runtime.installations.register({
        executablePath: codex24Bin,
        kind: 'codex'
      });

      // checkAll must immediately supersede old Claude (even without manual cache clear) and old Pi
      const all = await updater.checkAll();
      expect(all.items[claudeOld.runtimeId]).toMatchObject({
        status: 'managed_externally',
        updateAvailable: false,
        canOneClickUpdate: false,
        latestVersion: null,
        strategy: 'native_cli',
        reason: '同一安装目录下已安装更高版本 v2.1.346'
      });
      expect(all.items[claudeNew.runtimeId]).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: true,
        latestVersion: '2.1.346'
      });
      expect(all.items[piOld.runtimeId]).toMatchObject({
        status: 'managed_externally',
        updateAvailable: false,
        canOneClickUpdate: false,
        latestVersion: null,
        strategy: 'homebrew',
        reason: '同一安装目录下已安装更高版本 v1.9.0'
      });
      expect(all.items[piNew.runtimeId]).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: true,
        latestVersion: '1.9.0'
      });
      // Separate nvm Node versions remain independently updatable
      expect(all.items[codex22.runtimeId]).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        latestVersion: '1.10.0'
      });
      expect(all.items[codex24.runtimeId]).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        latestVersion: '1.10.0'
      });

      // checkOne(oldId) matches checkAll semantics 100%, even when an even newer upstream 2.1.350 appears
      claudeUpstream = '2.1.350';
      const fetchCountBeforeOldCheck = fetchMock.mock.calls.length;
      const singleClaudeOld = await updater.checkOne(claudeOld.runtimeId, { refresh: true });
      const singlePiOld = await updater.checkOne(piOld.runtimeId, { refresh: true });
      expect(fetchMock.mock.calls.length).toBe(fetchCountBeforeOldCheck);
      expect(singleClaudeOld).toMatchObject({
        status: 'managed_externally',
        updateAvailable: false,
        canOneClickUpdate: false,
        latestVersion: null,
        reason: '同一安装目录下已安装更高版本 v2.1.346'
      });
      expect(singlePiOld).toMatchObject({
        status: 'managed_externally',
        updateAvailable: false,
        canOneClickUpdate: false,
        latestVersion: null,
        reason: '同一安装目录下已安装更高版本 v1.9.0'
      });
      // Only the latest sibling in the family participates in upstream update detection
      const singleClaudeNew = await updater.checkOne(claudeNew.runtimeId, { refresh: true });
      expect(singleClaudeNew).toMatchObject({
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        latestVersion: '2.1.350'
      });

      // applyUpdate on superseded old snapshots short-circuits cleanly with zero subprocess spawns
      const oldClaudeApply = await updater.applyUpdate(claudeOld.runtimeId);
      expect(oldClaudeApply).toMatchObject({
        runtimeId: claudeOld.runtimeId,
        updatedRuntimeId: claudeNew.runtimeId,
        installation: claudeNew,
        previousVersion: 'v2.1.322',
        currentVersion: 'v2.1.346',
        updated: false
      });
      const oldPiApply = await updater.applyUpdate(piOld.runtimeId);
      expect(oldPiApply).toMatchObject({
        runtimeId: piOld.runtimeId,
        updatedRuntimeId: piNew.runtimeId,
        installation: piNew,
        previousVersion: 'v1.8.0',
        currentVersion: 'v1.9.0',
        updated: false
      });
      expect(runCommandSpy).not.toHaveBeenCalled();
    } finally {
      await updater.close();
    }
  });
});

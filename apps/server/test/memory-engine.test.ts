import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  MEMORY_ENTRY_SHA256,
  resolveMemoryEngine
} from '../src/memory/engine.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'workbench-memory-engine-'));
  directories.push(directory);
  return directory;
}
function copyInstalledPackage(base: string): string {
  const installed = resolveMemoryEngine();
  const packageRoot = path.dirname(path.dirname(installed.entryPath));
  const targetRoot = path.join(base, 'node_modules', '@modelcontextprotocol', 'server-memory');
  mkdirSync(path.join(targetRoot, 'dist'), { recursive: true });
  copyFileSync(path.join(packageRoot, 'package.json'), path.join(targetRoot, 'package.json'));
  copyFileSync(installed.entryPath, path.join(targetRoot, 'dist', 'index.js'));
  return path.join(targetRoot, 'package.json');
}

describe('workspace-local pinned memory engine resolution', () => {
  it('accepts a workspace-root node_modules hoist', () => {
    const base = temporaryDirectory();
    const workspaceRoot = path.join(base, 'workspace');
    const serverRoot = path.join(workspaceRoot, 'apps', 'server');
    const packageFile = copyInstalledPackage(workspaceRoot);
    const resolved = resolveMemoryEngine({
      resolvePackage: () => packageFile,
      serverRoot,
      workspaceRoot
    });
    expect(resolved.entrySha256).toBe(MEMORY_ENTRY_SHA256);
    expect(resolved.entryPath.startsWith(realpathSync(path.join(workspaceRoot, 'node_modules')))).toBe(true);
  });

  it('accepts a server-local node_modules installation', () => {
    const base = temporaryDirectory();
    const workspaceRoot = path.join(base, 'workspace');
    const serverRoot = path.join(workspaceRoot, 'apps', 'server');
    const packageFile = copyInstalledPackage(serverRoot);
    const resolved = resolveMemoryEngine({
      resolvePackage: () => packageFile,
      serverRoot,
      workspaceRoot
    });
    expect(resolved.entrySha256).toBe(MEMORY_ENTRY_SHA256);
    expect(resolved.entryPath.startsWith(realpathSync(path.join(serverRoot, 'node_modules')))).toBe(true);
  });

  it('rejects a workspace installation symlink that points to an external package', () => {
    const base = temporaryDirectory();
    const workspaceRoot = path.join(base, 'workspace');
    const serverRoot = path.join(workspaceRoot, 'apps', 'server');
    const externalPackageFile = copyInstalledPackage(path.join(base, 'external'));
    const externalRoot = path.dirname(externalPackageFile);
    const installRoot = path.join(workspaceRoot, 'node_modules', '@modelcontextprotocol', 'server-memory');
    mkdirSync(path.dirname(installRoot), { recursive: true });
    symlinkSync(externalRoot, installRoot, 'dir');
    try {
      resolveMemoryEngine({
        resolvePackage: () => path.join(installRoot, 'package.json'),
        serverRoot,
        workspaceRoot
      });
      throw new Error('expected linked external package rejection');
    } catch (error) {
      expect(error).toMatchObject({ code: 'memory_engine_unavailable' });
    }
  });

  it('rejects an external-only package even with the same version and entry bytes', () => {
    const base = temporaryDirectory();
    const workspaceRoot = path.join(base, 'workspace');
    const serverRoot = path.join(workspaceRoot, 'apps', 'server');
    const packageFile = copyInstalledPackage(path.join(base, 'external'));
    try {
      resolveMemoryEngine({
        resolvePackage: () => packageFile,
        serverRoot,
        workspaceRoot
      });
      throw new Error('expected external package rejection');
    } catch (error) {
      expect(error).toMatchObject({ code: 'memory_engine_unavailable' });
    }
  });
});

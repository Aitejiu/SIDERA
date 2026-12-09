import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { buildMacPickerInvocation, MAC_PICKER_SCRIPT } from '../src/system-path-picker.js';
import { WorkspaceRootRegistry } from '../src/workspace-root-registry.js';
import { browseWorkspaceDirectories } from '../src/workspace-inspector.js';

const tempDirs: string[] = [];
const apps: SideraApp[] = [];

function tempDir(prefix = 'ux-handy-1-'): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(directory);
  return directory;
}

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('UX-HANDY-1 native path picker and dynamic workspace roots', () => {
  it('passes user input to osascript as argv without interpolating the AppleScript source', () => {
    const defaultDir = tempDir('ux-handy-picker-default-');
    const prompt = '选择 "项目" ; do shell script "rm -rf /"';
    const invocation = buildMacPickerInvocation({
      mode: 'directory',
      prompt,
      defaultPath: defaultDir
    });
    expect(invocation.command).toBe('osascript');
    expect(invocation.args[0]).toBe('-e');
    expect(invocation.args[1]).toBe(MAC_PICKER_SCRIPT);
    expect(MAC_PICKER_SCRIPT).toContain('on run argv');
    expect(MAC_PICKER_SCRIPT).toContain('item 1 of argv');
    expect(MAC_PICKER_SCRIPT).not.toContain(prompt);
    expect(invocation.args.slice(2)).toEqual(['--', 'directory', prompt, defaultDir]);
  });

  it('registers picked roots with pinned identity and persists 0o600 state outside strict sandboxes', () => {
    const dataDir = tempDir('ux-handy-registry-data-');
    const staticRoot = tempDir('ux-handy-registry-static-');
    const home = tempDir('ux-handy-registry-home-');
    mkdirSync(path.join(home, 'Desktop'));
    mkdirSync(path.join(home, 'Projects'));
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [staticRoot],
      defaultHomeProjectRoot: true,
      persistUserWorkspaceRoots: true,
      homeDirectory: home
    });
    expect(registry.getStaticProjectRoots()).toEqual([staticRoot, home]);
    expect(registry.listAdditionalProjectRoots()).toEqual([]);

    const picked = tempDir('ux-handy-registry-picked-');
    expect(registry.authorizePickedDirectory(picked)).toBe(true);
    expect(registry.listAdditionalProjectRoots()).toEqual([picked]);
    const persisted = path.join(dataDir, 'user-workspace-roots.json');
    expect(statSync(persisted).mode & 0o777).toBe(0o600);

    const reloaded = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [staticRoot],
      defaultHomeProjectRoot: true,
      persistUserWorkspaceRoots: true,
      homeDirectory: home
    });
    expect(reloaded.listAdditionalProjectRoots()).toEqual([picked]);
  });

  it('refuses to escape an explicit strict project root', () => {
    const dataDir = tempDir('ux-handy-strict-data-');
    const staticRoot = tempDir('ux-handy-strict-root-');
    const outside = tempDir('ux-handy-strict-outside-');
    const inside = path.join(staticRoot, 'inside');
    mkdirSync(inside);
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [staticRoot],
      strictProjectRoots: true,
      persistUserWorkspaceRoots: true
    });
    expect(registry.authorizePickedDirectory(outside)).toBe(false);
    expect(registry.authorizePickedDirectory(inside)).toBe(true);
    expect(registry.listAdditionalProjectRoots()).toEqual([]);
  });

  it('rejects filesystem root and symlink picks', () => {
    const dataDir = tempDir('ux-handy-reject-data-');
    const root = tempDir('ux-handy-reject-root-');
    const outside = tempDir('ux-handy-reject-outside-');
    const link = path.join(root, 'link');
    symlinkSync(outside, link);
    const registry = new WorkspaceRootRegistry({ dataDir, projectRoots: [root] });
    expect(registry.authorizePickedDirectory('/')).toBe(false);
    expect(registry.authorizePickedDirectory(link)).toBe(false);
  });

  it('never loads persisted dynamic roots when the host is strict', () => {
    const dataDir = tempDir('ux-handy-strict-persist-data-');
    const sandbox = tempDir('ux-handy-strict-persist-sandbox-');
    const outside = tempDir('ux-handy-strict-persist-outside-');
    writeFileSync(
      path.join(dataDir, 'user-workspace-roots.json'),
      JSON.stringify({ roots: [outside] })
    );
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [sandbox],
      strictProjectRoots: true,
      persistUserWorkspaceRoots: true
    });
    expect(registry.listAdditionalProjectRoots()).toEqual([]);
    expect(registry.authorizePickedDirectory(outside)).toBe(false);
  });

  it('ignores persisted filesystem roots and symlink entries', () => {
    const dataDir = tempDir('ux-handy-persist-safe-data-');
    const root = tempDir('ux-handy-persist-safe-root-');
    const outside = tempDir('ux-handy-persist-safe-outside-');
    const link = path.join(root, 'persisted-link');
    symlinkSync(outside, link);
    writeFileSync(
      path.join(dataDir, 'user-workspace-roots.json'),
      JSON.stringify({ roots: ['/', link, outside] })
    );
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [root],
      persistUserWorkspaceRoots: true
    });
    expect(registry.listAdditionalProjectRoots()).toEqual([outside]);
  });

  it('authorizes a native-picked directory through the HTTP route and reuses it immediately', async () => {
    const dataDir = tempDir('ux-handy-pick-data-');
    const picked = tempDir('ux-handy-pick-dir-');
    const app = await createSideraApp({
      dataDir,
      systemPathPicker: async () => ({ cancelled: false, path: picked })
    });
    apps.push(app);

    const pickedResponse = await app.app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      headers: { 'content-type': 'application/json' },
      payload: { mode: 'directory', authorizeWorkspace: true, prompt: '选择项目' }
    });
    expect(pickedResponse.statusCode).toBe(200);
    expect(pickedResponse.json().data).toMatchObject({
      cancelled: false,
      path: picked,
      authorized: true
    });

    const browse = await app.app.inject({
      method: 'GET',
      url: '/api/workspace-directories'
    });
    expect(browse.statusCode).toBe(200);
    expect(browse.json().data.roots).toContainEqual({
      name: path.basename(picked),
      path: picked
    });

    const tree = await app.app.inject({
      method: 'GET',
      url: `/api/workspace-tree?directory=${encodeURIComponent(picked)}`
    });
    expect(tree.statusCode).toBe(200);
    expect(tree.json().data.entries).toEqual([]);
  });

  it('returns the canonical realpath when a picked directory has a symlink parent', async () => {
    const dataDir = tempDir('ux-handy-realpath-data-');
    const realParent = tempDir('ux-handy-realpath-parent-');
    const pickedReal = path.join(realParent, 'picked');
    mkdirSync(pickedReal);
    const aliasParent = tempDir('ux-handy-realpath-alias-');
    const alias = path.join(aliasParent, 'alias');
    symlinkSync(realParent, alias);
    const aliasPicked = path.join(alias, 'picked');
    const app = await createSideraApp({
      dataDir,
      systemPathPicker: async () => ({ cancelled: false, path: aliasPicked })
    });
    apps.push(app);

    const response = await app.app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      headers: { 'content-type': 'application/json' },
      payload: { mode: 'directory', authorizeWorkspace: true }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data.path).toBe(pickedReal);
    expect(response.json().data.authorized).toBe(true);
  });

  it('validates pick-path bodies and reports cancellation without errors', async () => {
    const dataDir = tempDir('ux-handy-pick-validation-');
    const app = await createSideraApp({
      dataDir,
      systemPathPicker: async () => ({ cancelled: true, path: null })
    });
    apps.push(app);

    for (const payload of [
      { mode: 'file', unknown: true },
      { mode: 'nope' },
      { mode: 'directory', prompt: 'x'.repeat(121) },
      { mode: 'directory', defaultPath: 'relative/path' }
    ]) {
      const response = await app.app.inject({
        method: 'POST',
        url: '/api/system/pick-path',
        headers: { 'content-type': 'application/json' },
        payload
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe('invalid_request');
    }

    const cancelled = await app.app.inject({
      method: 'POST',
      url: '/api/system/pick-path',
      headers: { 'content-type': 'application/json' },
      payload: { mode: 'directory' }
    });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().data).toEqual({
      cancelled: true,
      path: null,
      authorized: false
    });
  });

  it('adds authorized home metadata and real quick locations to the browse result', async () => {
    const dataDir = tempDir('ux-handy-browse-data-');
    const home = tempDir('ux-handy-browse-home-');
    mkdirSync(path.join(home, 'Desktop'));
    mkdirSync(path.join(home, 'Documents'));
    mkdirSync(path.join(home, 'Projects'));
    symlinkSync(tempDir('ux-handy-browse-link-'), path.join(home, 'Downloads'));
    const registry = new WorkspaceRootRegistry({
      dataDir,
      projectRoots: [home],
      homeDirectory: home
    });
    const result = await browseWorkspaceDirectories(undefined, registry.getAuthorizedRoots(), {
      homeDirectory: home
    });
    expect(result.homeDirectory).toBe(home);
    expect(result.quickLocations).toEqual(
      expect.arrayContaining([
        { label: '主目录', path: home },
        { label: '桌面', path: path.join(home, 'Desktop') },
        { label: '文稿', path: path.join(home, 'Documents') },
        { label: '项目', path: path.join(home, 'Projects') }
      ])
    );
    expect(result.quickLocations?.some((item) => item.path.endsWith('/Downloads'))).toBe(false);
  });
});

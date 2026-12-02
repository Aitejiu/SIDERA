import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createWorkbenchApp, type WorkbenchApp } from '../src/app.js';

const directories: string[] = [];
const apps: WorkbenchApp[] = [];

function setup(): { dataDir: string; webDistDir: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-web-static-'));
  directories.push(root);
  const dataDir = path.join(root, 'data');
  const webDistDir = path.join(root, 'web');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(webDistDir, { recursive: true });
  writeFileSync(
    path.join(webDistDir, 'index.html'),
    '<!doctype html><html><body><div id="root">web-shell</div></body></html>'
  );
  return { dataDir, webDistDir };
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('W07 web static fallback', () => {
  it('serves the built index for approved page deep links only', async () => {
    const { dataDir, webDistDir } = setup();
    const app = await createWorkbenchApp({ dataDir, webDistDir });
    apps.push(app);

    const approved = [
      '/chats',
      '/chats/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/roles',
      '/roles/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/runtimes',
      '/runtimes/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/runtime-configs',
      '/runtime-configs/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/skills',
      '/skills/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/terminals',
      '/terminals/',
      '/terminals/7863af96-bafc-488d-bc65-384c9a73e58e',
      '/terminals/7863af96-bafc-488d-bc65-384c9a73e58e/',
      '/terminals/t-1/',
      '/connections'
    ];
    for (const url of approved) {
      const response = await app.app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.body).toContain('web-shell');
    }

    for (const url of [
      '/roles/a/b',
      '/runtimes/a/b',
      '/runtime-configs/a/b',
      '/skills/a/b',
      '/chats/a/b',
      '/terminals//',
      '/terminals/a/b',
      '/terminals/a/b/',
      '/tasks',
      '/connections/extra',
      '/api/not-a-route',
      '/api/interactive-terminals/a/b'
    ]) {
      const response = await app.app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      if (url.startsWith('/api/')) {
        expect(response.headers['content-type']).toContain('application/json');
      }
    }

    const invalidTerminalIdApi = await app.app.inject({
      method: 'GET',
      url: '/api/interactive-terminals/not-a-uuid'
    });
    expect(invalidTerminalIdApi.statusCode).toBe(400);
    expect(invalidTerminalIdApi.headers['content-type']).toContain('application/json');

    const resourceMissing = await app.app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(resourceMissing.statusCode).toBe(404);

    for (const url of [
      '/chats',
      '/roles',
      '/runtimes',
      '/runtime-configs',
      '/skills',
      '/terminals',
      '/connections'
    ]) {
      const nonGet = await app.app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload: {}
      });
      expect(nonGet.statusCode).toBe(404);
      expect(nonGet.headers['content-type']).toContain('application/json');
    }
  });

  it('keeps the JSON health route and the no-web fallback honest', async () => {
    const { dataDir } = setup();
    const app = await createWorkbenchApp({ dataDir });
    apps.push(app);

    const health = await app.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().service).toBe('agent-workbench');

    for (const url of [
      '/chats',
      '/roles',
      '/runtimes',
      '/runtime-configs',
      '/skills',
      '/terminals',
      '/connections'
    ]) {
      const page = await app.app.inject({ method: 'GET', url });
      expect(page.statusCode).toBe(404);
      expect(page.json()).toEqual({ error: 'not_found' });
    }
  });
});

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

describe('W06 web static fallback', () => {
  it('serves the built index for approved chat deep links only', async () => {
    const { dataDir, webDistDir } = setup();
    const app = await createWorkbenchApp({ dataDir, webDistDir });
    apps.push(app);

    for (const url of ['/chats', '/chats/7863af96-bafc-488d-bc65-384c9a73e58e']) {
      const response = await app.app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.body).toContain('web-shell');
    }

    const apiMissing = await app.app.inject({ method: 'GET', url: '/api/not-a-route' });
    expect(apiMissing.statusCode).toBe(404);
    expect(apiMissing.headers['content-type']).toContain('application/json');

    const resourceMissing = await app.app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(resourceMissing.statusCode).toBe(404);

    const nonGet = await app.app.inject({
      method: 'POST',
      url: '/chats',
      headers: { 'content-type': 'application/json' },
      payload: {}
    });
    expect(nonGet.statusCode).toBe(404);
    expect(nonGet.headers['content-type']).toContain('application/json');
  });

  it('keeps the JSON health route and the no-web fallback honest', async () => {
    const { dataDir } = setup();
    const app = await createWorkbenchApp({ dataDir });
    apps.push(app);

    const health = await app.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().service).toBe('agent-workbench');

    const chats = await app.app.inject({ method: 'GET', url: '/chats' });
    expect(chats.statusCode).toBe(404);
    expect(chats.json()).toEqual({ error: 'not_found' });
  });
});

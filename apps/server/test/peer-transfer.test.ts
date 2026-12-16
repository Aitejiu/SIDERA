import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import {
  decodeJoinCode,
  encodeJoinCode,
  extractTarGzToDirectory,
  getPeerTransferService,
  type SshRunner
} from '../src/peer-transfer/index.js';

const temporaryDirectories: string[] = [];
const openApps: SideraApp[] = [];

function temporaryDirectory(prefix = 'sidera-pt-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

async function listenApp(
  app: SideraApp
): Promise<{ readonly baseUrl: string; readonly port: number }> {
  await app.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.app.addresses().find((a) => typeof a !== 'string' && a.port > 0);
  if (!addr || typeof addr === 'string') throw new Error('Failed to resolve port.');
  return { baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function waitFor<T>(
  fn: () => T | Promise<T>,
  predicate: (val: T) => boolean,
  timeoutMs = 6_000,
  label = 'condition'
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastVal: T | undefined;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (predicate(lastVal)) return lastVal;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(lastVal)}`);
}

interface HttpBufferResponse {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

function httpRequestBuffer(
  rawUrl: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: Buffer | string;
    readonly timeoutMs?: number;
  } = {}
): Promise<HttpBufferResponse> {
  const url = new URL(rawUrl);
  const bodyBuf =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8');
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(bodyBuf !== undefined && options.headers?.['content-length'] === undefined
        ? { 'content-length': String(bodyBuf.byteLength) }
        : {})
    };
    const req = http.request(
      url,
      { method: options.method ?? 'GET', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.once('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
        res.once('error', reject);
      }
    );
    const timer = setTimeout(() => {
      req.destroy(new Error('http request timeout'));
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    req.once('close', () => clearTimeout(timer));
    req.once('error', reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

function jsonBody(res: HttpBufferResponse): Record<string, any> {
  return JSON.parse(res.body.toString('utf8')) as Record<string, any>;
}

async function requestJson(
  rawUrl: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<HttpBufferResponse> {
  return httpRequestBuffer(rawUrl, {
    method,
    headers: {
      'content-type': 'application/json',
      ...headers
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

function countPartFiles(dir: string): number {
  return walkFiles(dir).filter((file) => file.endsWith('.part')).length;
}

async function pairPhone(app: SideraApp, baseUrl: string): Promise<string> {
  const pairingRes = await app.app.inject({
    method: 'POST',
    url: '/api/remote/pairings',
    payload: { label: 'Test Phone' }
  });
  expect(pairingRes.statusCode).toBe(201);
  const pairingCode = pairingRes.json().data.pairingCode as string;
  const claim = await fetch(`${baseUrl}/api/remote/pairings/claim`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.10'
    },
    body: JSON.stringify({ code: pairingCode })
  });
  expect(claim.status).toBe(200);
  return claim.headers.get('set-cookie')!.split(';', 1)[0]!;
}

async function uploadWithPhone(
  baseUrl: string,
  cookie: string,
  chatId: string,
  filename: string,
  body: Buffer,
  query = ''
): Promise<HttpBufferResponse> {
  return httpRequestBuffer(
    `${baseUrl}/api/chats/${chatId}/workspace-uploads${query}`,
    {
      method: 'POST',
      headers: {
        cookie,
        'x-forwarded-for': '203.0.113.10',
        'content-type': 'application/x-sidera-stream',
        'x-filename': encodeURIComponent(filename),
        'content-length': String(body.byteLength)
      },
      body
    }
  );
}

function buildOctal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function buildTarGz(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly type?: string;
    readonly content?: Buffer;
    readonly linkname?: string;
  }>
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const type = entry.type ?? '0';
    const content = entry.content ?? Buffer.alloc(0);
    header.write(entry.name.slice(0, 100), 0, 'utf8');
    header.write(buildOctal(type === '0' ? 0o644 : 0o755, 8), 100, 'ascii');
    header.write(buildOctal(0, 8), 108, 'ascii');
    header.write(buildOctal(0, 8), 116, 'ascii');
    header.write(buildOctal(type === '0' ? content.byteLength : 0, 12), 124, 'ascii');
    header.write(buildOctal(0, 12), 136, 'ascii');
    header[156] = type.charCodeAt(0);
    if (entry.linkname !== undefined) header.write(entry.linkname.slice(0, 100), 157, 'utf8');
    header.write('ustar\0', 257, 'utf8');
    header.write('00', 263, 'utf8');
    for (let i = 148; i < 156; i += 1) header[i] = 0x20;
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);
    if (type === '0' && content.byteLength > 0) {
      blocks.push(content);
      const pad = (512 - (content.byteLength % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

afterEach(async () => {
  for (const app of openApps.splice(0).reverse()) {
    await app.close();
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('peer-transfer join codes and SSH pairing', () => {
  it('mints sidera-join:// codes, races candidates in parallel, rejects malformed/expired codes and links peers', async () => {
    const dirA = temporaryDirectory();
    const dirB = temporaryDirectory();
    const appA = await createSideraApp({
      dataDir: dirA,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) =>
        port > 0
          ? [{ kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port}` }]
          : []
    });
    openApps.push(appA);
    appA.remoteAccess.updateSettings({ machineLabel: 'Peer Alpha' });
    const epA = await listenApp(appA);

    const appB = await createSideraApp({
      dataDir: dirB,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) =>
        port > 0
          ? [{ kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port}` }]
          : []
    });
    openApps.push(appB);
    const epB = await listenApp(appB);

    const mint = await requestJson(`${epA.baseUrl}/api/peer-transfer/join/mint-code`, 'POST', {
      labelHint: 'Join Me'
    });
    expect(mint.statusCode).toBe(201);
    const minted = jsonBody(mint).data;
    expect(minted.joinCode.startsWith('sidera-join://')).toBe(true);
    expect(minted.urls).toContain(epA.baseUrl);
    expect(minted.selfLabel).toBe('Peer Alpha');
    expect(typeof minted.expiresAt).toBe('string');
    const decoded = decodeJoinCode(minted.joinCode);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) throw new Error('expected valid join code');

    const racingCode = encodeJoinCode({
      ...decoded.payload,
      u: ['http://127.0.0.1:1', epA.baseUrl]
    });
    const accept = await requestJson(`${epB.baseUrl}/api/peer-transfer/join/accept-code`, 'POST', {
      joinCode: racingCode,
      machineLabel: 'Peer Beta'
    });
    expect(accept.statusCode).toBe(200);
    const accepted = jsonBody(accept).data;
    expect(accepted.connectedUrl).toBe(epA.baseUrl);
    expect(accepted.peerLabel).toBe('Peer Alpha');
    expect(accepted.status.uplink.connected).toBe(true);
    expect(accepted.status.uplink.hubUrl).toBe(epA.baseUrl);

    const malformed = await requestJson(
      `${epB.baseUrl}/api/peer-transfer/join/accept-code`,
      'POST',
      { joinCode: 'not-a-join-code' }
    );
    expect(malformed.statusCode).toBe(400);
    expect(jsonBody(malformed).error).toBe('invalid_join_code');

    const expiredCode = encodeJoinCode({
      ...decoded.payload,
      t: 'expired-token',
      exp: new Date(Date.now() - 5_000).toISOString()
    });
    const expired = await requestJson(
      `${epB.baseUrl}/api/peer-transfer/join/accept-code`,
      'POST',
      { joinCode: expiredCode }
    );
    expect(expired.statusCode).toBe(410);
    expect(jsonBody(expired).error).toBe('join_code_expired');
    void epB;
  });

  it('supports SSH local_to_remote and remote_to_local handshakes, blocks injection and enforces local_owner', async () => {
    // local_to_remote: remote exposes a reachable loopback endpoint.
    const remoteDir1 = temporaryDirectory();
    const remote1 = await createSideraApp({
      dataDir: remoteDir1,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) =>
        port > 0
          ? [{ kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port}` }]
          : []
    });
    openApps.push(remote1);
    remote1.remoteAccess.updateSettings({ machineLabel: 'Remote One' });
    const remoteEp1 = await listenApp(remote1);

    const seenSshCalls: Array<{ sshHost: string; remotePort: number; path: string }> = [];
    const makeRunner = (targetBase: string): SshRunner => async (req) => {
      seenSshCalls.push({ sshHost: req.sshHost, remotePort: req.remotePort, path: req.path });
      if (req.sshHost === 'unreachable-host') {
        return { ok: false, exitCode: 255, stdout: '', stderr: 'ssh: connect timed out' };
      }
      const res = await httpRequestBuffer(`${targetBase}${req.path}`, {
        method: req.method,
        headers: req.body === undefined ? {} : { 'content-type': 'application/json' },
        ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) })
      });
      return {
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({ statusCode: res.statusCode, body: res.body.toString('utf8') }),
        stderr: ''
      };
    };

    const localDir1 = temporaryDirectory();
    const local1 = await createSideraApp({
      dataDir: localDir1,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) =>
        port > 0
          ? [{ kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port}` }]
          : [],
      peerTransferSshRunner: makeRunner(remoteEp1.baseUrl)
    });
    openApps.push(local1);
    const localEp1 = await listenApp(local1);

    const sshRes = await requestJson(`${localEp1.baseUrl}/api/peer-transfer/join/ssh`, 'POST', {
      sshHost: 'csu',
      labelHint: 'Remote One'
    });
    expect(sshRes.statusCode).toBe(200);
    const sshData = jsonBody(sshRes).data;
    expect(sshData.direction).toBe('local_to_remote');
    expect(sshData.peerMachineId).toBe(remote1.remoteAccess.getSettings().machineId);
    expect(sshData.peerLabel).toBe('Remote One');
    expect(sshData.endpointUsed).toBe(remoteEp1.baseUrl);
    expect(seenSshCalls[0]?.sshHost).toBe('csu');
    expect(seenSshCalls[0]?.remotePort).toBe(4519);
    expect(local1.federation.getStatus().uplink.connected).toBe(true);
    expect(local1.federation.getStatus().uplink.hubUrl).toBe(remoteEp1.baseUrl);

    // remote_to_local: remote has no reachable endpoints, local mints and remote connects back.
    const remoteDir2 = temporaryDirectory();
    const remote2 = await createSideraApp({
      dataDir: remoteDir2,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: () => []
    });
    openApps.push(remote2);
    remote2.remoteAccess.updateSettings({ machineLabel: 'Remote Two' });
    const remoteEp2 = await listenApp(remote2);

    const localDir2 = temporaryDirectory();
    const local2 = await createSideraApp({
      dataDir: localDir2,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: () => [],
      peerTransferSshRunner: makeRunner(remoteEp2.baseUrl)
    });
    openApps.push(local2);
    const localEp2 = await listenApp(local2);

    const sshRes2 = await requestJson(`${localEp2.baseUrl}/api/peer-transfer/join/ssh`, 'POST', {
      sshHost: 'user@vps.example',
      remotePort: 4520,
      labelHint: 'Remote Two'
    });
    expect(sshRes2.statusCode).toBe(200);
    const sshData2 = jsonBody(sshRes2).data;
    expect(sshData2.direction).toBe('remote_to_local');
    expect(sshData2.peerMachineId).toBe(remote2.remoteAccess.getSettings().machineId);
    expect(sshData2.peerLabel).toBe('Remote Two');
    expect(sshData2.endpointUsed).toBe(localEp2.baseUrl);
    expect(remote2.federation.getStatus().uplink.connected).toBe(true);
    expect(remote2.federation.getStatus().uplink.hubUrl).toBe(localEp2.baseUrl);
    expect(seenSshCalls.some((c) => c.remotePort === 4520)).toBe(true);

    // SSH argument injection and malformed hosts are rejected.
    for (const badHost of ['-oProxyCommand=id', 'host -oProxyCommand=id', 'a\nb', '']) {
      const bad = await requestJson(`${localEp1.baseUrl}/api/peer-transfer/join/ssh`, 'POST', {
        sshHost: badHost
      });
      expect(bad.statusCode).toBe(400);
      expect(jsonBody(bad).error).toBe('invalid_ssh_host');
    }

    const unreachable = await requestJson(`${localEp1.baseUrl}/api/peer-transfer/join/ssh`, 'POST', {
      sshHost: 'unreachable-host'
    });
    expect(unreachable.statusCode).toBe(502);
    expect(jsonBody(unreachable).error).toBe('ssh_unreachable');

    // paired_device cookie (remote phone) must be refused for SSH pairing.
    const phoneDir = temporaryDirectory();
    const phoneApp = await createSideraApp({
      dataDir: phoneDir,
      remoteAccessEnabled: true
    });
    openApps.push(phoneApp);
    const phoneEp = await listenApp(phoneApp);
    const cookie = await pairPhone(phoneApp, phoneEp.baseUrl);
    const blocked = await requestJson(
      `${phoneEp.baseUrl}/api/peer-transfer/join/ssh`,
      'POST',
      { sshHost: 'csu' },
      { cookie, 'x-forwarded-for': '203.0.113.10' }
    );
    expect(blocked.statusCode).toBe(403);
    expect(jsonBody(blocked).error).toBe('local_owner_required');
  });
});

describe('streaming chat/workspace uploads and downloads', () => {
  it('streams multi-format files for paired_device, dedupes names, isolates no-workspace chat uploads and blocks traversal/symlinks/aborts', async () => {
    const dataDir = temporaryDirectory('sidera-upload-data-');
    const projectDir = temporaryDirectory('sidera-upload-proj-');
    const outsideDir = temporaryDirectory('sidera-outside-');
    mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    writeFileSync(path.join(projectDir, 'src', 'hello.txt'), 'hello workspace\n', 'utf8');
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret\n', 'utf8');
    symlinkSync(outsideDir, path.join(projectDir, 'linkdir'));
    symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(projectDir, 'secret-link.txt'));
    mkdirSync(path.join(projectDir, '.git'), { recursive: true });
    writeFileSync(path.join(projectDir, '.git', 'config'), '[core]\n', 'utf8');

    const app = await createSideraApp({
      dataDir,
      projectRoots: [projectDir],
      remoteAccessEnabled: true
    });
    openApps.push(app);
    const { baseUrl } = await listenApp(app);
    const cookie = await pairPhone(app, baseUrl);

    const role = await app.modules.catalog.service.createRole({ name: 'Upload Coder' });
    const chatWithWorkspace = await app.modules.chat.service.create({
      roleId: role.roleId,
      directory: projectDir,
      title: 'Workspace Upload Chat'
    });
    const chatNoWorkspace = await app.modules.chat.service.create({
      roleId: role.roleId,
      title: 'Personal Assistant'
    });
    const today = new Date().toISOString().slice(0, 10);

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const first = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'photo.jpg',
      jpeg
    );
    expect(first.statusCode).toBe(201);
    const firstData = jsonBody(first).data;
    expect(firstData.inWorkspace).toBe(true);
    expect(firstData.filename).toBe('photo.jpg');
    expect(firstData.relativePath).toBe(`.sidera-uploads/${today}/photo.jpg`);
    expect(firstData.savedPath).toBe(
      path.join(realpathSync(projectDir), '.sidera-uploads', today, 'photo.jpg')
    );
    expect(firstData.sizeBytes).toBe(jpeg.byteLength);
    expect(firstData.sha256).toBe(sha256(jpeg));
    expect(firstData.kind).toBe('image');
    expect(firstData.mimeType).toBe('image/jpeg');
    expect(firstData.downloadPath).toBe(
      `chats/${chatWithWorkspace.chatId}/workspace-download?path=${encodeURIComponent(
        `.sidera-uploads/${today}/photo.jpg`
      )}`
    );
    expect(readFileSync(firstData.savedPath).equals(jpeg)).toBe(true);
    expect(statSync(firstData.savedPath).mode & 0o777).toBe(0o600);

    const duplicate = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'photo.jpg',
      jpeg
    );
    expect(duplicate.statusCode).toBe(201);
    expect(jsonBody(duplicate).data.filename).toBe('photo-1.jpg');
    expect(jsonBody(duplicate).data.relativePath).toBe(`.sidera-uploads/${today}/photo-1.jpg`);

    // .pdf to workspace root targetSubdir=''
    const pdf = Buffer.from('%PDF-1.7 fake pdf body');
    const pdfUpload = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'report.pdf',
      pdf,
      '?targetSubdir='
    );
    expect(pdfUpload.statusCode).toBe(201);
    const pdfData = jsonBody(pdfUpload).data;
    expect(pdfData.relativePath).toBe('report.pdf');
    expect(pdfData.kind).toBe('document');
    expect(pdfData.mimeType).toBe('application/pdf');

    // .zip into no-workspace personal assistant chat -> chat-uploads/<chatId>/<date>/
    const zip = Buffer.from('PK\u0003\u0004 fake zip archive');
    const zipUpload = await uploadWithPhone(
      baseUrl,
      cookie,
      chatNoWorkspace.chatId,
      'bundle.zip',
      zip
    );
    expect(zipUpload.statusCode).toBe(201);
    const zipData = jsonBody(zipUpload).data;
    expect(zipData.inWorkspace).toBe(false);
    expect(zipData.relativePath).toBeNull();
    expect(zipData.kind).toBe('archive');
    expect(zipData.savedPath).toBe(
      path.join(realpathSync(dataDir), 'chat-uploads', chatNoWorkspace.chatId, today, 'bundle.zip')
    );
    expect(statSync(zipData.savedPath).mode & 0o777).toBe(0o600);
    expect(zipData.downloadPath).toBe(
      `chats/${chatNoWorkspace.chatId}/chat-uploads/${today}/${encodeURIComponent('bundle.zip')}`
    );

    // Chat upload download endpoint serves exact bytes with nosniff + attachment disposition.
    const downloadNoWorkspace = await httpRequestBuffer(
      `${baseUrl}/api/${zipData.downloadPath}`,
      { headers: { cookie, 'x-forwarded-for': '203.0.113.10' } }
    );
    expect(downloadNoWorkspace.statusCode).toBe(200);
    expect(downloadNoWorkspace.body.equals(zip)).toBe(true);
    expect(downloadNoWorkspace.headers['x-content-type-options']).toBe('nosniff');
    expect(String(downloadNoWorkspace.headers['content-disposition'])).toContain('attachment;');
    expect(String(downloadNoWorkspace.headers['content-type'])).toContain('application/zip');

    // Workspace file raw download + inline image behavior.
    const rawDownload = await httpRequestBuffer(
      `${baseUrl}/api/chats/${chatWithWorkspace.chatId}/workspace-download?path=${encodeURIComponent('src/hello.txt')}`
    );
    expect(rawDownload.statusCode).toBe(200);
    expect(rawDownload.body.toString('utf8')).toBe('hello workspace\n');
    expect(rawDownload.headers['x-content-type-options']).toBe('nosniff');
    expect(Number(rawDownload.headers['content-length'])).toBe(rawDownload.body.byteLength);
    expect(String(rawDownload.headers['content-disposition'])).toContain(
      `attachment; filename*=UTF-8''hello.txt`
    );

    const inlineImage = await httpRequestBuffer(
      `${baseUrl}/api/chats/${chatWithWorkspace.chatId}/workspace-download?path=${encodeURIComponent(
        `.sidera-uploads/${today}/photo.jpg`
      )}&inline=1`
    );
    expect(inlineImage.statusCode).toBe(200);
    expect(inlineImage.headers['content-disposition']).toBe('inline');
    expect(inlineImage.body.equals(jpeg)).toBe(true);

    // Path security: .git/.ssh/traversal/symlink escapes rejected.
    const gitWrite = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'x.txt',
      Buffer.from('x'),
      '?targetSubdir=.git'
    );
    expect(gitWrite.statusCode).toBe(403);
    expect(jsonBody(gitWrite).error).toBe('project_not_authorized');

    const sshWrite = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'x.txt',
      Buffer.from('x'),
      '?targetSubdir=.ssh'
    );
    expect(sshWrite.statusCode).toBe(403);

    const traversalWrite = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'x.txt',
      Buffer.from('x'),
      `?targetSubdir=${encodeURIComponent('../escape')}`
    );
    expect(traversalWrite.statusCode).toBe(400);
    expect(jsonBody(traversalWrite).error).toBe('invalid_upload_path');

    const symlinkWrite = await uploadWithPhone(
      baseUrl,
      cookie,
      chatWithWorkspace.chatId,
      'x.txt',
      Buffer.from('x'),
      '?targetSubdir=linkdir'
    );
    expect(symlinkWrite.statusCode).toBe(403);
    expect(jsonBody(symlinkWrite).error).toBe('project_not_authorized');

    const gitDownload = await httpRequestBuffer(
      `${baseUrl}/api/chats/${chatWithWorkspace.chatId}/workspace-download?path=${encodeURIComponent('.git/config')}`
    );
    expect(gitDownload.statusCode).toBe(403);

    const symlinkDownload = await httpRequestBuffer(
      `${baseUrl}/api/chats/${chatWithWorkspace.chatId}/workspace-download?path=${encodeURIComponent('secret-link.txt')}`
    );
    expect(symlinkDownload.statusCode).toBe(403);

    // Aborted mid-stream upload must leave zero .part files.
    const abortUrl = `${baseUrl}/api/chats/${chatWithWorkspace.chatId}/workspace-uploads?targetSubdir=abort-check`;
    const abortReq = http.request(
      abortUrl,
      {
        method: 'POST',
        headers: {
          cookie,
          'x-forwarded-for': '203.0.113.10',
          'content-type': 'application/x-sidera-stream',
          'x-filename': encodeURIComponent('huge.bin'),
          'content-length': String(5 * 1024 * 1024)
        }
      }
    );
    abortReq.on('error', () => undefined);
    abortReq.write(Buffer.alloc(32 * 1024, 0x41));
    await waitFor(
      () => countPartFiles(path.join(projectDir, 'abort-check')),
      (count) => count > 0,
      3_000,
      'part file created while streaming'
    );
    abortReq.destroy();
    await waitFor(
      () => countPartFiles(path.join(projectDir, 'abort-check')),
      (count) => count === 0,
      4_000,
      'aborted upload cleans .part'
    );
    expect(existsSync(path.join(projectDir, 'abort-check', 'huge.bin'))).toBe(false);
  });

  it('streams directory downloads as single-pass POSIX .tar.gz skipping symlinks/.git/.ssh and supports archive extraction', async () => {
    const dataDir = temporaryDirectory();
    const projectDir = temporaryDirectory();
    mkdirSync(path.join(projectDir, 'assets', 'nested'), { recursive: true });
    mkdirSync(path.join(projectDir, 'assets', '.git'), { recursive: true });
    mkdirSync(path.join(projectDir, 'assets', '.ssh'), { recursive: true });
    writeFileSync(path.join(projectDir, 'assets', 'a.txt'), 'alpha\n', 'utf8');
    writeFileSync(path.join(projectDir, 'assets', 'nested', 'b.txt'), 'beta\n', 'utf8');
    writeFileSync(path.join(projectDir, 'assets', '.git', 'secret.txt'), 'nope\n', 'utf8');
    writeFileSync(path.join(projectDir, 'assets', '.ssh', 'id.txt'), 'nope\n', 'utf8');
    const outside = temporaryDirectory();
    writeFileSync(path.join(outside, 'outside.txt'), 'outside\n', 'utf8');
    symlinkSync(path.join(outside, 'outside.txt'), path.join(projectDir, 'assets', 'link.txt'));

    const app = await createSideraApp({ dataDir, projectRoots: [projectDir] });
    openApps.push(app);
    const { baseUrl } = await listenApp(app);
    const role = await app.modules.catalog.service.createRole({ name: 'Tar Coder' });
    const chat = await app.modules.chat.service.create({
      roleId: role.roleId,
      directory: projectDir
    });

    const res = await httpRequestBuffer(
      `${baseUrl}/api/chats/${chat.chatId}/workspace-download?path=${encodeURIComponent(
        'assets'
      )}&archive=tar.gz`
    );
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['content-type'])).toBe('application/gzip');
    expect(String(res.headers['content-disposition'])).toContain(
      `attachment; filename*=UTF-8''assets.tar.gz`
    );
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true);

    const extractDir = temporaryDirectory('sidera-extract-');
    const asyncIterable = {
      async *[Symbol.asyncIterator]() {
        yield res.body;
      }
    };
    const extracted = await extractTarGzToDirectory({
      stream: asyncIterable,
      destinationDir: extractDir
    });
    expect(extracted.entryCount).toBeGreaterThanOrEqual(3);
    expect(readFileSync(path.join(extractDir, 'assets', 'a.txt'), 'utf8')).toBe('alpha\n');
    expect(readFileSync(path.join(extractDir, 'assets', 'nested', 'b.txt'), 'utf8')).toBe(
      'beta\n'
    );
    expect(existsSync(path.join(extractDir, 'assets', 'link.txt'))).toBe(false);
    expect(existsSync(path.join(extractDir, 'assets', '.git'))).toBe(false);
    expect(existsSync(path.join(extractDir, 'assets', '.ssh'))).toBe(false);
    void chmodSync;
  });

  it('proxies paired_device streaming uploads through the federation hub into a remote workspace', async () => {
    const hubData = temporaryDirectory('sidera-proxy-hub-');
    const workerData = temporaryDirectory('sidera-proxy-worker-');
    const workerProject = temporaryDirectory('sidera-proxy-proj-');

    const hub = await createSideraApp({
      dataDir: hubData,
      remoteAccessEnabled: true,
      federationAllowLoopbackPeers: true
    });
    openApps.push(hub);
    const hubEp = await listenApp(hub);
    const cookie = await pairPhone(hub, hubEp.baseUrl);

    const worker = await createSideraApp({
      dataDir: workerData,
      projectRoots: [workerProject],
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) =>
        port > 0
          ? [{ kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port}` }]
          : []
    });
    openApps.push(worker);
    const workerEp = await listenApp(worker);
    const workerId = worker.remoteAccess.getSettings().machineId;
    const enrollment = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'Proxy Worker' }
    });
    expect(enrollment.statusCode).toBe(201);
    const connect = await worker.app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      payload: {
        hubUrl: hubEp.baseUrl,
        enrollmentToken: enrollment.json().data.enrollmentToken,
        machineLabel: 'Proxy Worker'
      }
    });
    expect(connect.statusCode).toBe(200);
    await waitFor(
      async () =>
        (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (status) =>
        status.machines.some(
          (m: { machineId: string; online: boolean }) =>
            m.machineId === workerId && m.online
        ),
      5_000,
      'proxy worker online'
    );

    const role = await worker.modules.catalog.service.createRole({ name: 'Proxy Coder' });
    const workerChat = await worker.modules.chat.service.create({
      roleId: role.roleId,
      directory: workerProject
    });
    const payload = Buffer.alloc(1.5 * 1024 * 1024, 0x5a);
    const proxied = await httpRequestBuffer(
      `${hubEp.baseUrl}/api/m/${workerId}/chats/${workerChat.chatId}/workspace-uploads`,
      {
        method: 'POST',
        headers: {
          cookie,
          'x-forwarded-for': '203.0.113.10',
          'content-type': 'application/x-sidera-stream',
          'x-filename': encodeURIComponent('proxied.bin'),
          'content-length': String(payload.byteLength)
        },
        body: payload
      }
    );
    expect(proxied.statusCode).toBe(201);
    const proxiedData = jsonBody(proxied).data;
    expect(proxiedData.inWorkspace).toBe(true);
    expect(proxiedData.sha256).toBe(sha256(payload));
    expect(readFileSync(proxiedData.savedPath).equals(payload)).toBe(true);
    expect(workerEp.baseUrl).toBeTruthy();

    // Cross-machine forwarded SSH pairing is refused even when initiated by local_owner.
    const forwardedSsh = await requestJson(
      `${hubEp.baseUrl}/api/m/${workerId}/peer-transfer/join/ssh`,
      'POST',
      { sshHost: 'csu' }
    );
    expect(forwardedSsh.statusCode).toBe(403);
    expect(jsonBody(forwardedSsh).error).toBe('local_owner_required');
  });
});

describe('single-pass fast peer transfer', () => {
  it('streams files/folders over direct P2P and hub relay with route cache, replay protection, malicious tar rejection, upload-to-machine, SSE and cancel cleanup', async () => {
    const hubDir = temporaryDirectory('sidera-hub-data-');
    const hubProject = temporaryDirectory('sidera-hub-proj-');
    mkdirSync(path.join(hubProject, 'src'), { recursive: true });
    const reportContent = Buffer.from('report-v1-content '.repeat(200), 'utf8');
    writeFileSync(path.join(hubProject, 'src', 'report.pdf'), reportContent);
    mkdirSync(path.join(hubProject, 'folderA', 'nested'), { recursive: true });
    writeFileSync(path.join(hubProject, 'folderA', 'one.txt'), 'one\n', 'utf8');
    writeFileSync(path.join(hubProject, 'folderA', 'nested', 'two.txt'), 'two\n', 'utf8');
    mkdirSync(path.join(hubProject, 'folderA', '.git'), { recursive: true });
    writeFileSync(path.join(hubProject, 'folderA', '.git', 'skip.txt'), 'skip\n', 'utf8');
    const outsideDir = temporaryDirectory('sidera-outside-');
    writeFileSync(path.join(outsideDir, 'out.txt'), 'out\n', 'utf8');
    symlinkSync(path.join(outsideDir, 'out.txt'), path.join(hubProject, 'folderA', 'link.txt'));

    const hub = await createSideraApp({
      dataDir: hubDir,
      projectRoots: [hubProject],
      federationAllowLoopbackPeers: true
    });
    openApps.push(hub);
    hub.remoteAccess.updateSettings({ machineLabel: 'Hub Mac' });
    const hubEp = await listenApp(hub);
    const hubRole = await hub.modules.catalog.service.createRole({ name: 'Hub Coder' });
    const hubChat = await hub.modules.chat.service.create({
      roleId: hubRole.roleId,
      directory: hubProject
    });

    // Direct worker exposes a reachable loopback endpoint (optionally through a fake proxy).
    const workerDir = temporaryDirectory('sidera-worker-data-');
    const workerProject = temporaryDirectory('sidera-worker-proj-');
    mkdirSync(path.join(workerProject, 'merged'), { recursive: true });
    writeFileSync(path.join(workerProject, 'merged', 'existing.txt'), 'existing\n', 'utf8');
    let workerPort = 0;
    let endpointOverride: string | null = null;
    const worker = await createSideraApp({
      dataDir: workerDir,
      projectRoots: [workerProject],
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) => {
        const p = port || workerPort;
        const url = endpointOverride ?? `http://127.0.0.1:${p}`;
        return p > 0 ? [{ kind: 'overlay_ip', address: '127.0.0.1', url }] : [];
      }
    });
    openApps.push(worker);
    worker.remoteAccess.updateSettings({ machineLabel: 'Worker One' });
    const workerEp = await listenApp(worker);
    workerPort = workerEp.port;
    worker.federation.setListenPort(workerEp.port);

    const enroll = async (target: SideraApp, targetDir: string, label: string): Promise<void> => {
      const enr = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/enrollments',
        payload: { labelHint: label }
      });
      expect(enr.statusCode).toBe(201);
      const token = enr.json().data.enrollmentToken as string;
      const connect = await target.app.inject({
        method: 'POST',
        url: '/api/federation/uplink/connect',
        payload: { hubUrl: hubEp.baseUrl, enrollmentToken: token, machineLabel: label }
      });
      expect(connect.statusCode).toBe(200);
      void targetDir;
    };
    await enroll(worker, workerDir, 'Worker One');
    const workerId = worker.remoteAccess.getSettings().machineId;
    await waitFor(
      async () =>
        (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (status) =>
        status.machines.some(
          (m: { machineId: string; online: boolean; endpoints: unknown[] }) =>
            m.machineId === workerId && m.online && m.endpoints.length > 0
        ),
      5_000,
      'worker online with endpoint'
    );

    // Relay-only worker exposes no endpoints; traffic must fall back through hub tunnel.
    const relayDir = temporaryDirectory('sidera-relay-data-');
    const relayProject = temporaryDirectory('sidera-relay-proj-');
    const relayWorker = await createSideraApp({
      dataDir: relayDir,
      projectRoots: [relayProject],
      federationAllowLoopbackPeers: false,
      federationEndpointProvider: () => []
    });
    openApps.push(relayWorker);
    relayWorker.remoteAccess.updateSettings({ machineLabel: 'Relay Worker' });
    await listenApp(relayWorker);
    await enroll(relayWorker, relayDir, 'Relay Worker');
    const relayId = relayWorker.remoteAccess.getSettings().machineId;
    await waitFor(
      async () =>
        (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (status) =>
        status.machines.some(
          (m: { machineId: string; online: boolean }) =>
            m.machineId === relayId && m.online
        ),
      5_000,
      'relay worker online'
    );

    // 1) Direct P2P file transfer with sourceChatId relative path to workspace_relative.
    const sendDirect = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourceChatId: hubChat.chatId,
      sourcePath: 'src/report.pdf',
      targetMachineId: workerId,
      placement: 'workspace_relative',
      targetDirectory: workerProject,
      targetRelativePath: 'src/report.pdf'
    });
    expect(sendDirect.statusCode).toBe(201);
    const directJob = jsonBody(sendDirect).data.job;
    expect(directJob.status).toBe('completed');
    expect(directJob.routeUsed).toBe('overlay_p2p');
    expect(directJob.sha256).toBe(sha256(reportContent));
    expect(directJob.sizeBytes).toBe(reportContent.byteLength);
    const workerSaved = path.join(realpathSync(workerProject), 'src', 'report.pdf');
    expect(directJob.savedPath).toBe(workerSaved);
    expect(readFileSync(workerSaved).equals(reportContent)).toBe(true);
    expect(statSync(workerSaved).mode & 0o777).toBe(0o600);

    // Route cache populated for 5 minutes; second send hits cache without re-probing.
    const service = getPeerTransferService(hub.app)!;
    const cacheEntry = service.getRouteCacheEntry(workerId);
    expect(cacheEntry?.url).toBe(workerEp.baseUrl);
    const ttl = (cacheEntry?.expiresAtMs ?? 0) - Date.now();
    expect(ttl).toBeGreaterThan(4 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(5 * 60 * 1000 + 100);
    expect(service.getRouteProbeCount(workerId)).toBe(1);

    const sendInbox = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: workerId,
      placement: 'inbox'
    });
    expect(sendInbox.statusCode).toBe(201);
    const inboxJob = jsonBody(sendInbox).data.job;
    expect(inboxJob.routeUsed).toBe('overlay_p2p');
    expect(service.getRouteProbeCount(workerId)).toBe(1);
    const today = new Date().toISOString().slice(0, 10);
    const inboxSaved = path.join(
      realpathSync(workerDir),
      'inbox',
      today,
      'report.pdf'
    );
    expect(inboxJob.savedPath).toBe(inboxSaved);
    expect(readFileSync(inboxSaved).equals(reportContent)).toBe(true);

    // CLI alias route is available on local_owner.
    const cliSend = await requestJson(`${hubEp.baseUrl}/api/cli/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: workerId,
      placement: 'inbox'
    });
    expect(cliSend.statusCode).toBe(201);
    expect(jsonBody(cliSend).data.job.status).toBe('completed');

    // 2) Direct P2P folder transfer merging into same-named project-relative folder.
    const sendFolder = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'folderA'),
      targetMachineId: workerId,
      placement: 'workspace_relative',
      targetDirectory: workerProject,
      targetRelativePath: 'merged'
    });
    expect(sendFolder.statusCode).toBe(201);
    const folderJob = jsonBody(sendFolder).data.job;
    expect(folderJob.kind).toBe('folder');
    expect(folderJob.routeUsed).toBe('overlay_p2p');
    const mergedDir = path.join(realpathSync(workerProject), 'merged');
    expect(readFileSync(path.join(mergedDir, 'existing.txt'), 'utf8')).toBe('existing\n');
    expect(readFileSync(path.join(mergedDir, 'one.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(path.join(mergedDir, 'nested', 'two.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(path.join(mergedDir, 'link.txt'))).toBe(false);
    expect(existsSync(path.join(mergedDir, '.git'))).toBe(false);

    // 3) Relay fallback: small file + folder succeed via hub_relay.
    const relaySmall = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: relayId,
      placement: 'inbox'
    });
    expect(relaySmall.statusCode).toBe(201);
    const relayJob = jsonBody(relaySmall).data.job;
    expect(relayJob.status).toBe('completed');
    expect(relayJob.routeUsed).toBe('hub_relay');
    const relayInbox = path.join(realpathSync(relayDir), 'inbox', today, 'report.pdf');
    expect(relayJob.savedPath).toBe(relayInbox);
    expect(readFileSync(relayInbox).equals(reportContent)).toBe(true);

    const relayFolder = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'folderA'),
      targetMachineId: relayId,
      placement: 'workspace_relative',
      targetDirectory: relayProject,
      targetRelativePath: 'relay-folder'
    });
    expect(relayFolder.statusCode).toBe(201);
    expect(jsonBody(relayFolder).data.job.routeUsed).toBe('hub_relay');
    const relayFolderDir = path.join(realpathSync(relayProject), 'relay-folder');
    expect(readFileSync(path.join(relayFolderDir, 'nested', 'two.txt'), 'utf8')).toBe('two\n');
    expect(existsSync(path.join(relayFolderDir, '.git'))).toBe(false);

    // Relay > 20 MiB requires explicit confirmation (409) before any bytes move.
    const bigPath = path.join(hubProject, 'big.bin');
    const bigSize = 20 * 1024 * 1024 + 1024;
    writeFileSync(bigPath, '');
    truncateSync(bigPath, bigSize);
    const relayConfirm = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: bigPath,
      targetMachineId: relayId,
      placement: 'inbox',
      confirmRelay: false
    });
    expect(relayConfirm.statusCode).toBe(409);
    const confirmBody = jsonBody(relayConfirm);
    expect(confirmBody.error).toBe('relay_confirmation_required');
    expect(confirmBody.sizeBytes).toBe(bigSize);
    expect(confirmBody.softSingleLimitBytes).toBe(20 * 1024 * 1024);
    expect(existsSync(path.join(realpathSync(relayDir), 'inbox', today, 'big.bin'))).toBe(false);

    // 4) Browser upload-to-machine bridges a single stream directly to target inbox.
    const airdropBody = Buffer.from('airdrop from browser '.repeat(50), 'utf8');
    const airdrop = await httpRequestBuffer(
      `${hubEp.baseUrl}/api/peer-transfer/upload-to-machine?targetMachineId=${workerId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-filename': encodeURIComponent('airdrop.txt'),
          'content-length': String(airdropBody.byteLength)
        },
        body: airdropBody
      }
    );
    expect(airdrop.statusCode).toBe(201);
    const airdropJob = jsonBody(airdrop).data.job;
    expect(airdropJob.direction).toBe('upload_to_machine');
    expect(airdropJob.status).toBe('completed');
    expect(airdropJob.routeUsed).toBe('overlay_p2p');
    expect(airdropJob.sha256).toBe(sha256(airdropBody));
    const airdropPath = path.join(realpathSync(workerDir), 'inbox', today, 'airdrop.txt');
    expect(airdropJob.savedPath).toBe(airdropPath);
    expect(readFileSync(airdropPath).equals(airdropBody)).toBe(true);
    expect(countPartFiles(path.join(workerDir, 'inbox'))).toBe(0);

    // 5) SSE job.updated events throttled and subscriber cleaned up on disconnect.
    const sseChunks: string[] = [];
    const sseReq = http.get(`${hubEp.baseUrl}/api/peer-transfer/events`, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => sseChunks.push(chunk));
    });
    sseReq.on('error', () => undefined);
    await waitFor(() => sseChunks.join(''), (text) => text.includes(': connected'), 3_000, 'SSE connected');
    expect(service.subscriberCount).toBe(1);
    const sseSend = httpRequestBuffer(`${hubEp.baseUrl}/api/peer-transfer/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourcePath: path.join(hubProject, 'src', 'report.pdf'),
        targetMachineId: workerId,
        placement: 'inbox'
      })
    });
    const sseText = await waitFor(
      () => sseChunks.join(''),
      (text) => text.includes('event: job.updated') && text.includes('report.pdf'),
      4_000,
      'SSE job.updated'
    );
    expect(sseText).toContain('"status":"completed"');
    const sseSendRes = await sseSend;
    expect(sseSendRes.statusCode).toBe(201);
    sseReq.destroy();
    await waitFor(() => service.subscriberCount, (count) => count === 0, 3_000, 'SSE cleanup');

    // 6) Mid-stream cancel aborts target stream and leaves zero .part/final residue.
    const cancelUpload = http.request(
      `${hubEp.baseUrl}/api/peer-transfer/upload-to-machine?targetMachineId=${workerId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-filename': encodeURIComponent('cancel-me.bin'),
          'content-length': String(5 * 1024 * 1024)
        }
      }
    );
    cancelUpload.on('error', () => undefined);
    cancelUpload.on('response', (res) => res.resume());
    cancelUpload.write(Buffer.alloc(32 * 1024, 0x42));
    const runningJob = await waitFor(
      async () => {
        const res = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/jobs`, 'GET');
        return jsonBody(res).data.jobs as Array<Record<string, any>>;
      },
      (jobs) =>
        jobs.some(
          (job) =>
            job.filename === 'cancel-me.bin' &&
            (job.status === 'running' || job.status === 'preparing')
        ),
      4_000,
      'upload job running'
    );
    const cancelJobId = runningJob.find((job) => job.filename === 'cancel-me.bin')!.jobId;
    await waitFor(
      () => countPartFiles(path.join(workerDir, 'inbox')),
      (count) => count > 0,
      3_000,
      'target .part created during upload'
    );
    const cancelRes = await requestJson(
      `${hubEp.baseUrl}/api/peer-transfer/jobs/${cancelJobId}/cancel`,
      'POST',
      {}
    );
    expect(cancelRes.statusCode).toBe(200);
    expect(jsonBody(cancelRes).data.job.status).toBe('cancelled');
    await waitFor(
      () => countPartFiles(path.join(workerDir, 'inbox')),
      (count) => count === 0,
      4_000,
      'cancel cleans target .part'
    );
    expect(
      existsSync(path.join(realpathSync(workerDir), 'inbox', today, 'cancel-me.bin'))
    ).toBe(false);
    cancelUpload.destroy();

    // 7) Concurrent ticket replay: exactly one 200 and one 403 p2p_ticket_replayed.
    const mintRes = await worker.app.inject({
      method: 'POST',
      url: '/api/peer-transfer/mint-receive-ticket',
      payload: { placement: 'inbox', archive: false, filename: 'race.bin' }
    });
    expect(mintRes.statusCode).toBe(200);
    const ticketSecret = mintRes.json().ticketSecret as string;
    expect(typeof mintRes.json().ticketId).toBe('string');
    const raceBody = Buffer.from('concurrent replay payload');
    const putOnce = async (): Promise<HttpBufferResponse> => {
      return new Promise((resolve) => {
        const req = http.request(
          `${workerEp.baseUrl}/api/peer-transfer/p2p-stream`,
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${ticketSecret}`,
              'content-type': 'application/x-sidera-stream',
              'content-length': String(raceBody.byteLength)
            }
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks)
              });
            });
          }
        );
        req.on('error', () => {
          resolve({ statusCode: 0, headers: {}, body: Buffer.alloc(0) });
        });
        req.end(raceBody);
      });
    };
    const [raceA, raceB] = await Promise.all([putOnce(), putOnce()]);
    const statuses = [raceA.statusCode, raceB.statusCode].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 403]);
    const replayRes = raceA.statusCode === 403 ? raceA : raceB;
    expect(jsonBody(replayRes).error).toBe('p2p_ticket_replayed');
    const raceFiles = walkFiles(path.join(workerDir, 'inbox')).filter((f) =>
      path.basename(f).startsWith('race')
    );
    expect(raceFiles).toHaveLength(1);
    expect(readFileSync(raceFiles[0]!).equals(raceBody)).toBe(true);

    // 8) Malicious tar entries (../ traversal and symlink) are rejected with zero residue.
    const maliciousCases: Array<{ readonly name: string; readonly tar: Buffer }> = [
      {
        name: 'evil-traversal',
        tar: buildTarGz([{ name: '../evil.txt', content: Buffer.from('evil') }])
      },
      {
        name: 'evil-symlink',
        tar: buildTarGz([{ name: 'link', type: '2', linkname: '/etc/passwd' }])
      }
    ];
    for (const attack of maliciousCases) {
      const ticket = await worker.app.inject({
        method: 'POST',
        url: '/api/peer-transfer/mint-receive-ticket',
        payload: { placement: 'inbox', archive: true, filename: attack.name }
      });
      expect(ticket.statusCode).toBe(200);
      const put = await httpRequestBuffer(
        `${workerEp.baseUrl}/api/peer-transfer/p2p-stream`,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${ticket.json().ticketSecret}`,
            'content-type': 'application/x-sidera-stream',
            'content-length': String(attack.tar.byteLength)
          },
          body: attack.tar
        }
      );
      expect(put.statusCode).toBe(400);
      expect(jsonBody(put).error).toBe('invalid_tar_entry');
      expect(existsSync(path.join(workerDir, 'evil.txt'))).toBe(false);
      expect(existsSync(path.join(workerDir, 'inbox', 'evil.txt'))).toBe(false);
      expect(existsSync(path.join(workerDir, 'inbox', today, attack.name))).toBe(false);
      expect(countPartFiles(path.join(workerDir, 'inbox'))).toBe(0);
    }

    // 9) Route cache hit long-TTL works; a dead cached endpoint is invalidated and falls back to relay.
    const fakeProxy = http.createServer((req, res) => {
      const targetUrl = new URL(req.url ?? '/', workerEp.baseUrl);
      const upstream = http.request(
        targetUrl,
        {
          method: req.method,
          headers: {
            ...req.headers,
            host: new URL(workerEp.baseUrl).host
          }
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        }
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    });
    await new Promise<void>((resolve) => fakeProxy.listen(0, '127.0.0.1', resolve));
    const fakeAddr = fakeProxy.address();
    if (fakeAddr === null || typeof fakeAddr === 'string') throw new Error('no proxy port');
    const proxyUrl = `http://127.0.0.1:${fakeAddr.port}`;
    endpointOverride = proxyUrl;
    worker.federation.setListenPort(workerEp.port);
    await waitFor(
      async () =>
        (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (status) =>
        status.machines.some(
          (m: { machineId: string; endpoints: Array<{ url: string }> }) =>
            m.machineId === workerId && m.endpoints.some((e) => e.url === proxyUrl)
        ),
      4_000,
      'hub sees proxy endpoint'
    );
    // Cached route points to old worker URL while worker endpoints changed -> cache invalidated,
    // probes new proxy endpoint, and succeeds through proxy.
    const probeBeforeProxy = service.getRouteProbeCount(workerId);
    const viaProxy = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: workerId,
      placement: 'inbox'
    });
    expect(viaProxy.statusCode).toBe(201);
    expect(jsonBody(viaProxy).data.job.routeUsed).toBe('overlay_p2p');
    expect(service.getRouteProbeCount(workerId)).toBe(probeBeforeProxy + 1);
    expect(service.getRouteCacheEntry(workerId)?.url).toBe(proxyUrl);
    const probeCached = service.getRouteProbeCount(workerId);
    const viaCachedProxy = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: workerId,
      placement: 'inbox'
    });
    expect(viaCachedProxy.statusCode).toBe(201);
    expect(service.getRouteProbeCount(workerId)).toBe(probeCached);
    // Kill the cached proxy endpoint: cached direct attempt fails, cache invalidates and relay succeeds.
    await new Promise<void>((resolve) => fakeProxy.close(() => resolve()));
    const fallback = await requestJson(`${hubEp.baseUrl}/api/peer-transfer/send`, 'POST', {
      sourcePath: path.join(hubProject, 'src', 'report.pdf'),
      targetMachineId: workerId,
      placement: 'inbox'
    });
    expect(fallback.statusCode).toBe(201);
    const fallbackJob = jsonBody(fallback).data.job;
    expect(fallbackJob.status).toBe('completed');
    expect(fallbackJob.routeUsed).toBe('hub_relay');
    expect(service.getRouteCacheEntry(workerId)).toBeUndefined();
    expect(service.getRouteProbeCount(workerId)).toBe(probeCached + 1);
  });
});

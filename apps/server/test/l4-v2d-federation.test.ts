import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeRuntime } from '@sidera/agent';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import type { SshRunnerPort } from '../src/shared/peer-transfer-ports.js';
import { extractTarStream } from '../src/shared/tar-stream.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  makeTempDir,
  waitForCondition,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function startServer(
  options: Parameters<typeof createSideraServer>[0],
  listen = true
): Promise<{ readonly server: SideraServerInstance; readonly baseUrl: string }> {
  const server = await createSideraServer(options);
  servers.push(server);
  if (!listen) return { server, baseUrl: '' };
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  return { server, baseUrl: address.url };
}

async function jsonFetch<T>(
  url: string,
  init: RequestInit = {}
): Promise<{ readonly status: number; readonly body: T; readonly text: string }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.body !== undefined && typeof init.body === 'string'
        ? { 'content-type': 'application/json' }
        : {}),
      ...(init.headers ?? {})
    }
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body: body as T, text };
}

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('L4-V2-D federation', () => {
  it('joins two live servers via one-time code, exposes panorama, proxies one hop safely, and distributes catalog', async () => {
    const { server: serverB, baseUrl: urlB } = await startServer({
      dataDir: makeTempDir('sdr-v2d-fed-b-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-fed-b-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-fed-b-home-'),
      networkInterfacesProvider: () => ({})
    });
    const { server: serverA, baseUrl: urlA } = await startServer({
      dataDir: makeTempDir('sdr-v2d-fed-a-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-fed-a-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-fed-a-home-'),
      networkInterfacesProvider: () => ({})
    });
    const initial = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/status`);
    expect(initial.status).toBe(200);
    expect(initial.body.isFederated).toBe(false);
    expect(initial.body.machines).toHaveLength(1);
    expect(initial.body.machines[0].isSelf).toBe(true);

    const created = await jsonFetch<Record<string, any>>(
      `${urlB}/api/peer-transfer/join/create-code`,
      { method: 'POST', body: '{}' }
    );
    expect(created.status).toBe(200);
    const joinCode = created.body.joinCode as string;
    expect(joinCode.startsWith('sidera-join://')).toBe(true);
    const decoded = JSON.parse(
      Buffer.from(joinCode.slice('sidera-join://'.length), 'base64url').toString('utf8')
    ) as Record<string, any>;
    expect(decoded.v).toBe(1);
    expect(Array.isArray(decoded.u)).toBe(true);
    expect(decoded.u.some((entry: string) => entry.includes(`:${new URL(urlB).port}`))).toBe(true);
    expect(typeof decoded.t).toBe('string');
    expect(typeof decoded.l).toBe('string');
    expect(decoded.exp).toBeGreaterThan(Date.now());

    const accepted = await jsonFetch<Record<string, any>>(
      `${urlA}/api/peer-transfer/join/accept-code`,
      {
        method: 'POST',
        body: JSON.stringify({ joinCode, machineLabel: 'Studio A' })
      }
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.ok).toBe(true);
    expect(accepted.body.machine.label).toBeTruthy();

    // Replaying the same one-time join code must be rejected.
    const replay = await jsonFetch<Record<string, any>>(
      `${urlA}/api/peer-transfer/join/accept-code`,
      { method: 'POST', body: JSON.stringify({ joinCode }) }
    );
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.body.error).toBe('invalid_join_code');

    const [statusA, statusB] = await Promise.all([
      jsonFetch<Record<string, any>>(`${urlA}/api/federation/status`),
      jsonFetch<Record<string, any>>(`${urlB}/api/federation/status`)
    ]);
    expect(statusA.body.isFederated).toBe(true);
    expect(statusA.body.machines).toHaveLength(2);
    expect(statusB.body.isFederated).toBe(true);
    expect(statusB.body.machines).toHaveLength(2);
    const peerBInA = statusA.body.machines.find(
      (machine: Record<string, any>) => machine.machineId === created.body.machineId
    );
    expect(peerBInA).toMatchObject({ isSelf: false, online: true });

    // Create a chat on B and proxy to it through A with single-hop guard.
    const chatCreated = await jsonFetch<Record<string, any>>(`${urlB}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude' })
    });
    expect(chatCreated.status).toBe(200);
    const chatBId = chatCreated.body.chat.id as string;

    const proxiedChats = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(created.body.machineId)}/api/chats`
    );
    expect(proxiedChats.status).toBe(200);
    expect(
      proxiedChats.body.chats.some((chat: Record<string, any>) => chat.id === chatBId)
    ).toBe(true);
    const proxiedCreate = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(created.body.machineId)}/api/chats`,
      {
        method: 'POST',
        body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', title: '代理创建会话' })
      }
    );
    expect(proxiedCreate.status, proxiedCreate.text).toBe(200);
    expect(proxiedCreate.body.chat.title).toBe('代理创建会话');

    const hopRejected = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(created.body.machineId)}/api/chats`,
      { headers: { 'x-sidera-federation-hop': '1' } }
    );
    expect(hopRejected.status).toBe(400);
    expect(hopRejected.body.error).toBe('federation_max_hops_exceeded');

    const shellForbidden = await jsonFetch<Record<string, any>>(
      `${urlA}/api/m/${encodeURIComponent(created.body.machineId)}/api/chats/${encodeURIComponent(chatBId)}/shell`,
      { method: 'POST', body: JSON.stringify({ command: 'echo nope' }) }
    );
    expect(shellForbidden.status).toBe(403);
    expect(shellForbidden.body.error).toBe('federation_host_action_forbidden');

    // Create skill + role on A and distribute role with automatic dependent skill provisioning.
    const skillMarkdown =
      '---\nname: fed-skill\ndescription: Federation skill\nversion: 1.0.0\n---\n# Fed Skill\n';
    const skillCreated = await jsonFetch<Record<string, any>>(`${urlA}/api/skills`, {
      method: 'POST',
      body: JSON.stringify({ slug: 'fed-skill', content: skillMarkdown })
    });
    expect(skillCreated.status).toBe(200);
    const rolePayload = {
      id: 'fed-role',
      name: '联邦角色',
      description: '跨机同步测试',
      avatar: 'pixel:coder',
      appendSystemPrompt: 'Be synced.',
      skillSlugs: ['fed-skill'],
      mcpServerNames: []
    };
    const roleCreated = await jsonFetch<Record<string, any>>(`${urlA}/api/roles`, {
      method: 'POST',
      body: JSON.stringify(rolePayload)
    });
    expect(roleCreated.status).toBe(200);

    const panoramaBefore = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/panorama`);
    expect(panoramaBefore.status).toBe(200);
    expect(panoramaBefore.body.machines).toHaveLength(2);
    expect(Object.keys(panoramaBefore.body.chatsByMachine)).toHaveLength(2);
    const roleMatrixBefore = panoramaBefore.body.catalogMatrix.roles.find(
      (entry: Record<string, any>) => entry.id === 'fed-role'
    );
    expect(roleMatrixBefore).toBeTruthy();
    expect(roleMatrixBefore.machines[created.body.machineId]).toBe('missing');
    expect(
      panoramaBefore.body.catalogMatrix.skills.find(
        (entry: Record<string, any>) => entry.id === 'fed-skill'
      ).machines[created.body.machineId]
    ).toBe('missing');

    const distributed = await jsonFetch<Record<string, any>>(
      `${urlA}/api/federation/catalog/distribute`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'role',
          ids: ['fed-role'],
          targetMachineIds: [created.body.machineId],
          mode: 'create_only'
        })
      }
    );
    expect(distributed.status).toBe(200);
    const resultItems = distributed.body.results[0].items as Array<Record<string, any>>;
    expect(
      resultItems.some(
        (item) => item.kind === 'skill' && item.id === 'fed-skill' && item.status === 'created' && item.dependency === true
      )
    ).toBe(true);
    expect(
      resultItems.some(
        (item) => item.kind === 'role' && item.id === 'fed-role' && item.status === 'created'
      )
    ).toBe(true);

    const rolesB = await jsonFetch<Record<string, any>>(`${urlB}/api/roles`);
    expect(
      rolesB.body.roles.some((role: Record<string, any>) => role.id === 'fed-role')
    ).toBe(true);
    const skillsB = await jsonFetch<Record<string, any>>(`${urlB}/api/skills`);
    expect(
      skillsB.body.skills.some((skill: Record<string, any>) => skill.slug === 'fed-skill')
    ).toBe(true);

    // Diverged target asset must not be overwritten silently.
    const modifiedRole = await jsonFetch<Record<string, any>>(`${urlB}/api/roles/fed-role`, {
      method: 'PUT',
      body: JSON.stringify({ ...rolePayload, description: 'B 机魔改版本' })
    });
    expect(modifiedRole.status).toBe(200);
    const conflictDistribution = await jsonFetch<Record<string, any>>(
      `${urlA}/api/federation/catalog/distribute`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'role',
          ids: ['fed-role'],
          targetMachineIds: [created.body.machineId],
          mode: 'create_only'
        })
      }
    );
    expect(conflictDistribution.status).toBe(200);
    expect(conflictDistribution.body.results[0].items[0].status).toBe('conflict');
    const roleBStillModified = await jsonFetch<Record<string, any>>(`${urlB}/api/roles`);
    expect(
      roleBStillModified.body.roles.find((role: Record<string, any>) => role.id === 'fed-role')
        .description
    ).toBe('B 机魔改版本');

    const overwritten = await jsonFetch<Record<string, any>>(
      `${urlA}/api/federation/catalog/distribute`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'role',
          ids: ['fed-role'],
          targetMachineIds: [created.body.machineId],
          mode: 'overwrite_confirmed'
        })
      }
    );
    expect(overwritten.status).toBe(200);
    expect(overwritten.body.results[0].items[0].status).toBe('updated');
    const roleBOverwritten = await jsonFetch<Record<string, any>>(`${urlB}/api/roles`);
    expect(
      roleBOverwritten.body.roles.find((role: Record<string, any>) => role.id === 'fed-role')
        .description
    ).toBe('跨机同步测试');

    // Rename + remove peer.
    const renamed = await jsonFetch<Record<string, any>>(
      `${urlA}/api/federation/machines/${encodeURIComponent(created.body.machineId)}`,
      { method: 'PATCH', body: JSON.stringify({ label: 'VPS 云端' }) }
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.machine.label).toBe('VPS 云端');
    const removed = await jsonFetch<Record<string, any>>(
      `${urlA}/api/federation/machines/${encodeURIComponent(created.body.machineId)}`,
      { method: 'DELETE' }
    );
    expect(removed.status).toBe(200);
    const afterRemoval = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/status`);
    expect(afterRemoval.body.isFederated).toBe(false);
  }, 30_000);

  it('rejects unsafe SSH targets and links through an injected SSH runner', async () => {
    const { baseUrl: urlB } = await startServer({
      dataDir: makeTempDir('sdr-v2d-ssh-b-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-ssh-b-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-ssh-b-home-'),
      networkInterfacesProvider: () => ({})
    });
    const calls: Array<{ readonly target: string; readonly args: readonly string[] }> = [];
    const sshRunner: SshRunnerPort = {
      async run(target, args) {
        calls.push({ target, args });
        const payloadIndex = args.indexOf('--data-binary') + 1;
        const url = args[args.length - 1] ?? '';
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: args[payloadIndex]
        });
        return {
          code: response.ok ? 0 : 1,
          stdout: await response.text(),
          stderr: response.ok ? '' : 'ssh offer failed'
        };
      }
    };
    const { baseUrl: urlA } = await startServer({
      dataDir: makeTempDir('sdr-v2d-ssh-a-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-ssh-a-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-ssh-a-home-'),
      networkInterfacesProvider: () => ({}),
      sshRunner
    });
    for (const badTarget of ['-oProxyCommand=id', 'host with space', 'host\nnewline', '', 'user@host;rm']) {
      const rejected = await jsonFetch<Record<string, any>>(`${urlA}/api/peer-transfer/join/ssh`, {
        method: 'POST',
        body: JSON.stringify({ sshTarget: badTarget, remotePort: 4519 })
      });
      expect(rejected.status, rejected.text).toBe(400);
      expect(rejected.body.error).toBe('invalid_ssh_target');
    }
    expect(calls).toHaveLength(0);

    const linked = await jsonFetch<Record<string, any>>(`${urlA}/api/peer-transfer/join/ssh`, {
      method: 'POST',
      body: JSON.stringify({ sshTarget: 'studio@vps.example', remotePort: Number(new URL(urlB).port) })
    });
    expect(linked.status).toBe(200);
    expect(linked.body.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.target).toBe('studio@vps.example');
    expect(calls[0]!.args[0]).toBe('curl');
    const statusA = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/status`);
    expect(statusA.body.isFederated).toBe(true);
    const statusB = await jsonFetch<Record<string, any>>(`${urlB}/api/federation/status`);
    expect(statusB.body.isFederated).toBe(true);
  }, 20_000);

  it('streams chat/workspace uploads, cleans aborted parts, downloads files and folder tar.gz safely', async () => {
    const dataDir = makeTempDir('sdr-v2d-stream-data-');
    const cwd = makeTempDir('sdr-v2d-stream-cwd-');
    const { baseUrl } = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-stream-home-')
    });
    const boundChat = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', cwd })
    });
    const boundChatId = boundChat.body.chat.id as string;
    const unboundChat = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', unbound: true })
    });
    const unboundChatId = unboundChat.body.chat.id as string;

    const uploadBound = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/chat/${encodeURIComponent(boundChatId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': encodeURIComponent('pixel.png')
        },
        body: TINY_PNG
      }
    );
    expect(uploadBound.status).toBe(200);
    const uploadedBound = (await uploadBound.json()) as Record<string, any>;
    expect(uploadedBound.relativePath).toMatch(/^\.sidera-uploads\/\d{4}-\d{2}-\d{2}\/pixel\.png$/);
    expect(uploadedBound.isImage).toBe(true);
    expect(uploadedBound.mimeType).toBe('image/png');
    expect(fs.readFileSync(uploadedBound.absolutePath).equals(TINY_PNG)).toBe(true);

    const uploadUnbound = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/chat/${encodeURIComponent(unboundChatId)}?filename=notes.md`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-sidera-stream' },
        body: '# Notes\n'
      }
    );
    expect(uploadUnbound.status).toBe(200);
    const uploadedUnbound = (await uploadUnbound.json()) as Record<string, any>;
    expect(uploadedUnbound.absolutePath.startsWith(path.join(dataDir, 'chat-uploads', unboundChatId))).toBe(true);
    expect(uploadedUnbound.relativePath.startsWith(`chat-uploads/${unboundChatId}/`)).toBe(true);
    expect(fs.readFileSync(uploadedUnbound.absolutePath, 'utf8')).toBe('# Notes\n');

    // Files larger than the global 16 MiB JSON limit must stream through the 10 GiB channel.
    const bigBuffer = Buffer.alloc(17 * 1024 * 1024, 7);
    const uploadLarge = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/chat/${encodeURIComponent(unboundChatId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': 'large-archive.bin',
          'x-sidera-size': String(bigBuffer.length)
        },
        body: bigBuffer
      }
    );
    expect(uploadLarge.status).toBe(200);
    const uploadedLarge = (await uploadLarge.json()) as Record<string, any>;
    expect(uploadedLarge.sizeBytes).toBe(bigBuffer.length);
    expect(fs.statSync(uploadedLarge.absolutePath).size).toBe(bigBuffer.length);

    // Aborted stream must clean its .part file quickly.
    const partDir = path.join(cwd, '.sidera-uploads', new Date().toISOString().slice(0, 10));
    await new Promise<void>((resolve) => {
      const url = new URL(
        `/api/peer-transfer/uploads/chat/${encodeURIComponent(unboundChatId)}?filename=aborted.bin`,
        baseUrl
      );
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: 'POST',
          headers: {
            'content-type': 'application/x-sidera-stream',
            'content-length': '1048576'
          }
        },
        (res) => {
          res.resume();
          resolve();
        }
      );
      req.on('error', () => resolve());
      req.write(Buffer.alloc(1024, 1));
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 80);
      }, 30);
    });
    const uploadsRoot = path.join(dataDir, 'chat-uploads', unboundChatId);
    const findParts = (dir: string): string[] => {
      const out: string[] = [];
      if (!fs.existsSync(dir)) return out;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...findParts(full));
        else if (entry.name.endsWith('.part')) out.push(full);
      }
      return out;
    };
    await waitForCondition(() => findParts(uploadsRoot).length === 0, 2000, 20);
    expect(findParts(partDir).length).toBe(0);

    // Workspace file upload + folder download tar.gz.
    const wsUpload = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/workspace/${encodeURIComponent(boundChatId)}?targetDir=docs`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': 'guide.txt'
        },
        body: 'hello federation'
      }
    );
    expect(wsUpload.status).toBe(200);
    const wsUploadBody = (await wsUpload.json()) as Record<string, any>;
    expect(wsUploadBody.relativePath).toBe('docs/guide.txt');
    expect(fs.readFileSync(path.join(cwd, 'docs', 'guide.txt'), 'utf8')).toBe('hello federation');
    writeFile(path.join(cwd, 'docs', 'nested', 'deep.txt'), 'nested content');
    fs.symlinkSync(path.join(cwd, 'docs', 'guide.txt'), path.join(cwd, 'docs', 'link.txt'));

    const fileDownload = await fetch(
      `${baseUrl}/api/peer-transfer/downloads/workspace/${encodeURIComponent(boundChatId)}?path=docs/guide.txt`
    );
    expect(fileDownload.status).toBe(200);
    expect(fileDownload.headers.get('content-disposition')).toContain('attachment');
    expect(await fileDownload.text()).toBe('hello federation');

    const dirDownload = await fetch(
      `${baseUrl}/api/peer-transfer/downloads/workspace/${encodeURIComponent(boundChatId)}?path=docs`
    );
    expect(dirDownload.status).toBe(200);
    expect(dirDownload.headers.get('content-type')).toContain('application/gzip');
    const tgz = Buffer.from(await dirDownload.arrayBuffer());
    const gunzipped = zlib.gunzipSync(tgz);
    const extractDir = makeTempDir('sdr-v2d-tar-extract-');
    const extracted = await extractTarStream(Readable.from([gunzipped]), extractDir);
    expect(extracted.files).toEqual(expect.arrayContaining(['docs/guide.txt', 'docs/nested/deep.txt']));
    expect(extracted.files.some((file) => file.includes('link.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(extractDir, 'docs', 'nested', 'deep.txt'), 'utf8')).toBe(
      'nested content'
    );

    // Upload real folder tar.gz stream into workspace target directory.
    const archiveSource = makeTempDir('sdr-v2d-archive-src-');
    writeFile(path.join(archiveSource, 'bundle', 'one.txt'), 'one');
    writeFile(path.join(archiveSource, 'bundle', 'sub', 'two.txt'), 'two');
    const gzip = zlib.createGzip();
    const sourceTar = (await import('../src/shared/tar-stream.js')).createTarArchiveStream(
      path.join(archiveSource, 'bundle'),
      'bundle'
    );
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      sourceTar.pipe(gzip);
      gzip.on('data', (chunk: Buffer) => chunks.push(chunk));
      gzip.on('end', () => resolve());
      gzip.on('error', reject);
    });
    const archiveUpload = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/workspace/${encodeURIComponent(boundChatId)}?targetDir=incoming&archive=tgz`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': 'bundle.tar.gz'
        },
        body: Buffer.concat(chunks)
      }
    );
    const archiveUploadText = await archiveUpload.text();
    expect(archiveUpload.status, archiveUploadText).toBe(200);
    expect(fs.readFileSync(path.join(cwd, 'incoming', 'bundle', 'sub', 'two.txt'), 'utf8')).toBe(
      'two'
    );

    // Symlink entries inside a .tar.gz upload must be rejected without extracting links.
    const maliciousSrc = makeTempDir('sdr-v2d-archive-bad-');
    writeFile(path.join(maliciousSrc, 'safe.txt'), 'safe');
    fs.symlinkSync('/etc/hostname', path.join(maliciousSrc, 'escape-link'));
    const badArchive = path.join(maliciousSrc, '..', `bad-${Date.now()}.tar.gz`);
    execFileSync('tar', ['-czf', badArchive, '-C', maliciousSrc, '.']);
    const badUpload = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/workspace/${encodeURIComponent(boundChatId)}?targetDir=bad-archive&archive=tgz`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-sidera-stream' },
        body: fs.readFileSync(badArchive)
      }
    );
    expect(badUpload.status).toBe(400);
    expect(fs.existsSync(path.join(cwd, 'bad-archive', 'escape-link'))).toBe(false);
  }, 30_000);

  it('falls back gracefully for non-vision models, accepts empty-text attachment sends, and transfers P2P with relay guard', async () => {
    const dataDir = makeTempDir('sdr-v2d-chat-data-');
    const cwd = makeTempDir('sdr-v2d-chat-cwd-');
    const fakeRuntime = createFakeRuntime({
      models: {
        claude: [
          { id: 'vision-pro', label: 'Vision Pro', supportsImages: true },
          { id: 'text-only', label: 'Text Only', supportsImages: false }
        ]
      },
      capabilities: {
        claude: {
          steer: true,
          images: true,
          manualCompaction: true,
          stopTask: false,
          fileChanges: true,
          nativeSessionFile: true,
          historyInjection: false,
          mcpTransports: ['stdio', 'http'],
          supportsMcpCredentials: true,
          supportsSystemPromptReplace: true,
          supportsAppendSystemPrompt: true,
          supportsNativeReadOnly: true,
          supportsSandboxReadOnlyFallback: true
        }
      }
    });
    const { baseUrl, server } = await startServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      hostHomeDir: makeTempDir('sdr-v2d-chat-home-'),
      networkInterfacesProvider: () => ({})
    });

    const visionChat = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({
        profileId: 'assistant',
        runtimeId: 'claude',
        model: 'vision-pro',
        cwd
      })
    });
    const visionId = visionChat.body.chat.id as string;
    const uploadVision = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/chat/${encodeURIComponent(visionId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': 'vision.png'
        },
        body: TINY_PNG
      }
    );
    const visionFile = (await uploadVision.json()) as Record<string, any>;
    const visionSend = await jsonFetch<Record<string, any>>(
      `${baseUrl}/api/chats/${encodeURIComponent(visionId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ text: '', uploadedFiles: [visionFile] })
      }
    );
    expect(visionSend.status).toBe(202);
    await waitForCondition(async () => {
      const detail = await jsonFetch<Record<string, any>>(
        `${baseUrl}/api/chats/${encodeURIComponent(visionId)}`
      );
      return (
        !detail.body.running &&
        detail.body.ledger.some((entry: Record<string, any>) => entry.kind === 'turn_completed')
      );
    });
    const visionDetail = await jsonFetch<Record<string, any>>(
      `${baseUrl}/api/chats/${encodeURIComponent(visionId)}`
    );
    const visionTurn = visionDetail.body.ledger.find(
      (entry: Record<string, any>) => entry.kind === 'turn_completed'
    );
    expect(
      (visionTurn.attachments as Array<Record<string, any>>).some(
        (attachment) => attachment.kind === 'image'
      )
    ).toBe(true);
    expect(fakeRuntime.getPrompts().some((prompt) => prompt.includes('已上传图片'))).toBe(true);

    const textChat = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({
        profileId: 'assistant',
        runtimeId: 'claude',
        model: 'text-only',
        cwd
      })
    });
    const textId = textChat.body.chat.id as string;
    const uploadImage = await fetch(
      `${baseUrl}/api/peer-transfer/uploads/chat/${encodeURIComponent(textId)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sidera-stream',
          'x-sidera-filename': 'text-fallback.png'
        },
        body: TINY_PNG
      }
    );
    const imageFile = (await uploadImage.json()) as Record<string, any>;
    const textSend = await jsonFetch<Record<string, any>>(
      `${baseUrl}/api/chats/${encodeURIComponent(textId)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({ text: '', uploadedFiles: [imageFile] })
      }
    );
    expect(textSend.status).toBe(202);
    await waitForCondition(async () => {
      const detail = await jsonFetch<Record<string, any>>(
        `${baseUrl}/api/chats/${encodeURIComponent(textId)}`
      );
      return (
        !detail.body.running &&
        detail.body.ledger.some((entry: Record<string, any>) => entry.kind === 'turn_completed')
      );
    });
    const textDetail = await jsonFetch<Record<string, any>>(
      `${baseUrl}/api/chats/${encodeURIComponent(textId)}`
    );
    const textTurn = textDetail.body.ledger.find(
      (entry: Record<string, any>) => entry.kind === 'turn_completed'
    );
    expect(textTurn.attachments).toBeUndefined();
    expect(fakeRuntime.getPrompts().some((prompt) => prompt.includes('已上传文件: text-fallback.png'))).toBe(true);

    // POST /api/chats also supports uploaded files with empty text for first message.
    const createWithFiles = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({
        profileId: 'assistant',
        runtimeId: 'claude',
        model: 'text-only',
        cwd,
        text: '',
        uploadedFiles: [imageFile]
      })
    });
    expect(createWithFiles.status).toBe(200);
    expect(createWithFiles.body.mode).toBe('started');
    await waitForCondition(async () => {
      const detail = await jsonFetch<Record<string, any>>(
        `${baseUrl}/api/chats/${encodeURIComponent(createWithFiles.body.chat.id)}`
      );
      return detail.body.ledger.some((entry: Record<string, any>) => entry.kind === 'turn_completed');
    });

    // P2P direct transfer to an unreachable fake peer triggers relay guard above 20 MiB.
    const fakePeer = await server.composition.modules.federation.registerPeer({
      machineId: 'mch_fake_unreachable',
      label: '离线远端',
      hostname: 'fake',
      platform: 'linux',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: 'peer-token-1234567890abcdef'
    });
    expect(fakePeer.machineId).toBe('mch_fake_unreachable');
    const transferChat = await jsonFetch<Record<string, any>>(`${baseUrl}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', cwd })
    });
    const transferChatId = transferChat.body.chat.id as string;
    const largePath = path.join(cwd, 'large.bin');
    const fd = fs.openSync(largePath, 'w');
    fs.ftruncateSync(fd, 21 * 1024 * 1024);
    fs.closeSync(fd);
    const guarded = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`, {
      method: 'POST',
      body: JSON.stringify({
        targetMachineId: 'mch_fake_unreachable',
        sourceChatId: transferChatId,
        sourcePath: 'large.bin',
        targetScope: 'downloads'
      })
    });
    expect(guarded.status).toBe(409);
    expect(guarded.body.error).toBe('relay_traffic_confirmation_required');

    // Direct P2P transfer between two live instances succeeds via streaming receive.
    const serverB = await startServer({
      dataDir: makeTempDir('sdr-v2d-p2p-b-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-p2p-b-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-p2p-b-home-'),
      networkInterfacesProvider: () => ({})
    });
    const code = await jsonFetch<Record<string, any>>(
      `${serverB.baseUrl}/api/peer-transfer/join/create-code`,
      { method: 'POST', body: '{}' }
    );
    const accept = await jsonFetch<Record<string, any>>(
      `${baseUrl}/api/peer-transfer/join/accept-code`,
      { method: 'POST', body: JSON.stringify({ joinCode: code.body.joinCode }) }
    );
    expect(accept.status).toBe(200);
    const remoteId = accept.body.machine.machineId as string;
    writeFile(path.join(cwd, 'small.txt'), 'p2p payload');
    const started = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`, {
      method: 'POST',
      body: JSON.stringify({
        targetMachineId: remoteId,
        sourceChatId: transferChatId,
        sourcePath: 'small.txt',
        targetScope: 'downloads'
      })
    });
    expect(started.status, started.text).toBe(200);
    const transferId = started.body.transferId as string;
    await waitForCondition(async () => {
      const list = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`);
      const job = (list.body.transfers as Array<Record<string, any>>).find(
        (entry) => entry.id === transferId
      );
      return job?.status === 'succeeded' || job?.status === 'failed';
    });
    const list = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`);
    const finished = (list.body.transfers as Array<Record<string, any>>).find(
      (entry) => entry.id === transferId
    );
    expect(finished?.status).toBe('succeeded');
    expect(
      fs.readFileSync(path.join(serverB.server.composition.dataDir, 'downloads', 'small.txt'), 'utf8')
    ).toBe('p2p payload');

    writeFile(path.join(cwd, 'bundle', 'inner', 'deep.txt'), 'directory payload');
    const dirStarted = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`, {
      method: 'POST',
      body: JSON.stringify({
        targetMachineId: remoteId,
        sourceChatId: transferChatId,
        sourcePath: 'bundle',
        targetScope: 'workspace_relative',
        targetDir: 'incoming'
      })
    });
    expect(dirStarted.status, dirStarted.text).toBe(200);
    const dirTransferId = dirStarted.body.transferId as string;
    await waitForCondition(async () => {
      const list = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`);
      const job = (list.body.transfers as Array<Record<string, any>>).find(
        (entry) => entry.id === dirTransferId
      );
      return job?.status === 'succeeded' || job?.status === 'failed';
    });
    const dirList = await jsonFetch<Record<string, any>>(`${baseUrl}/api/peer-transfer/transfers`);
    const dirFinished = (dirList.body.transfers as Array<Record<string, any>>).find(
      (entry) => entry.id === dirTransferId
    );
    expect(dirFinished?.status, JSON.stringify(dirFinished)).toBe('succeeded');
    expect(
      fs.readFileSync(
        path.join(
          serverB.server.composition.defaultWorkspaceCwd,
          'incoming',
          'bundle',
          'inner',
          'deep.txt'
        ),
        'utf8'
      )
    ).toBe('directory payload');
  }, 40_000);

  it('authenticates sidera-federation/1 Upgrade and proxies over the reverse duplex tunnel when direct endpoints are unreachable', async () => {
    const { server: serverB, baseUrl: urlB } = await startServer({
      dataDir: makeTempDir('sdr-v2d-tunnel-b-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-tunnel-b-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-tunnel-b-home-'),
      networkInterfacesProvider: () => ({})
    });
    const { server: serverA, baseUrl: urlA } = await startServer({
      dataDir: makeTempDir('sdr-v2d-tunnel-a-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-tunnel-a-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-tunnel-a-home-'),
      networkInterfacesProvider: () => ({})
    });
    const idA = serverA.composition.modules.federation.getSelfMachineId();
    const idB = serverB.composition.modules.federation.getSelfMachineId();
    const token = 'shared-tunnel-token-1234567890abcdef';
    await serverB.composition.modules.federation.registerPeer({
      machineId: idA,
      label: 'NAT 后的 Mac',
      endpoints: [{ kind: 'lan', url: 'http://127.0.0.1:1' }],
      peerToken: token,
      initiateTunnel: false
    });
    await serverA.composition.modules.federation.registerPeer({
      machineId: idB,
      label: '公网 VPS',
      endpoints: [{ kind: 'public', url: urlB }],
      peerToken: token,
      initiateTunnel: true
    });
    const chatOnA = await jsonFetch<Record<string, any>>(`${urlA}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude' })
    });
    expect(chatOnA.status).toBe(200);
    await waitForCondition(async () => {
      const response = await jsonFetch<Record<string, any>>(
        `${urlB}/api/m/${encodeURIComponent(idA)}/api/chats`
      );
      return (
        response.status === 200 &&
        response.body.chats.some((chat: Record<string, any>) => chat.id === chatOnA.body.chat.id)
      );
    }, 4000, 30);
    const proxied = await jsonFetch<Record<string, any>>(
      `${urlB}/api/m/${encodeURIComponent(idA)}/api/chats`
    );
    expect(proxied.status).toBe(200);
    const forbidden = await jsonFetch<Record<string, any>>(
      `${urlB}/api/m/${encodeURIComponent(idA)}/api/remote/settings`,
      { method: 'PATCH', body: JSON.stringify({ remoteEnabled: true }) }
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('federation_host_action_forbidden');

    // Small file transfer from B to A over the reverse tunnel (relay path).
    const chatOnB = await jsonFetch<Record<string, any>>(`${urlB}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude' })
    });
    writeFile(path.join(serverB.composition.defaultWorkspaceCwd, 'tunnel.txt'), 'tunneled!');
    const started = await jsonFetch<Record<string, any>>(`${urlB}/api/peer-transfer/transfers`, {
      method: 'POST',
      body: JSON.stringify({
        targetMachineId: idA,
        sourceChatId: chatOnB.body.chat.id,
        sourcePath: 'tunnel.txt',
        targetScope: 'downloads'
      })
    });
    expect(started.status, started.text).toBe(200);
    const transferId = started.body.transferId as string;
    await waitForCondition(async () => {
      const list = await jsonFetch<Record<string, any>>(`${urlB}/api/peer-transfer/transfers`);
      const job = (list.body.transfers as Array<Record<string, any>>).find(
        (entry) => entry.id === transferId
      );
      return job?.status === 'succeeded' || job?.status === 'failed';
    }, 4000, 30);
    const list = await jsonFetch<Record<string, any>>(`${urlB}/api/peer-transfer/transfers`);
    const job = (list.body.transfers as Array<Record<string, any>>).find(
      (entry) => entry.id === transferId
    );
    expect(job?.status, JSON.stringify(job)).toBe('succeeded');
    expect(
      fs.readFileSync(path.join(serverA.composition.dataDir, 'downloads', 'tunnel.txt'), 'utf8')
    ).toBe('tunneled!');

    // Raw Upgrade without a valid peer token must be rejected.
    const rawStatus = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(
        Number(new URL(urlB).port),
        '127.0.0.1'
      );
      let data = '';
      socket.on('connect', () => {
        socket.write(
          [
            'GET /api/federation/tunnel HTTP/1.1',
            `Host: ${new URL(urlB).host}`,
            'Connection: Upgrade',
            'Upgrade: sidera-federation/1',
            `X-Sidera-Peer-Machine: ${idA}`,
            'X-Sidera-Peer-Token: wrong-token-1234567890abcdef',
            '',
            ''
          ].join('\r\n')
        );
      });
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
        if (data.includes('\r\n')) {
          socket.destroy();
          resolve(data.split('\r\n')[0] ?? '');
        }
      });
      socket.on('error', reject);
    });
    expect(rawStatus).toContain('401');
  }, 20_000);

  it('marks a disconnected peer as offline snapshot while preserving its last panorama snapshot', async () => {
    const { baseUrl: urlB, server: serverB } = await startServer({
      dataDir: makeTempDir('sdr-v2d-snap-b-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-snap-b-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-snap-b-home-'),
      networkInterfacesProvider: () => ({})
    });
    const { baseUrl: urlA } = await startServer({
      dataDir: makeTempDir('sdr-v2d-snap-a-data-'),
      defaultWorkspaceCwd: makeTempDir('sdr-v2d-snap-a-cwd-'),
      runtimeEngine: createStubRuntimeEngine(),
      hostHomeDir: makeTempDir('sdr-v2d-snap-a-home-'),
      networkInterfacesProvider: () => ({})
    });
    const code = await jsonFetch<Record<string, any>>(`${urlB}/api/peer-transfer/join/create-code`, {
      method: 'POST',
      body: '{}'
    });
    const accepted = await jsonFetch<Record<string, any>>(
      `${urlA}/api/peer-transfer/join/accept-code`,
      { method: 'POST', body: JSON.stringify({ joinCode: code.body.joinCode }) }
    );
    expect(accepted.status).toBe(200);
    const peerId = accepted.body.machine.machineId as string;
    const chat = await jsonFetch<Record<string, any>>(`${urlB}/api/chats`, {
      method: 'POST',
      body: JSON.stringify({ profileId: 'assistant', runtimeId: 'claude', title: '快照保留会话' })
    });
    expect(chat.status).toBe(200);
    const beforeClose = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/panorama`);
    expect(beforeClose.status).toBe(200);
    expect(beforeClose.body.chatsByMachine[peerId]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: chat.body.chat.id })])
    );

    await serverB.close();
    await waitForCondition(async () => {
      const status = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/status`);
      const peer = status.body.machines.find(
        (machine: Record<string, any>) => machine.machineId === peerId
      );
      return peer?.online === false && peer?.isSnapshot === true;
    }, 4000, 40);
    const afterClose = await jsonFetch<Record<string, any>>(`${urlA}/api/federation/panorama`);
    expect(afterClose.status).toBe(200);
    const peerMachine = afterClose.body.machines.find(
      (machine: Record<string, any>) => machine.machineId === peerId
    );
    expect(peerMachine).toMatchObject({ online: false, isSnapshot: true });
    expect(afterClose.body.chatsByMachine[peerId]).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: chat.body.chat.id })])
    );
  }, 20_000);
});

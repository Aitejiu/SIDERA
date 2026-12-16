import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { parseCliArgs } from '../src/cli/parser.js';
import { resolveServerConfig, SideraConfigError } from '../src/config.js';
import { launchSidera } from '../src/main.js';
import {
  FederationFrameDecoder,
  HttpPeerTransportAdapter,
  PeerTransportSelector,
  encodeFederationFrame,
  type FederationFrame,
  type PeerEndpointCandidate,
  type PeerTransportPort
} from '../src/federation/index.js';

const temporaryDirectories: string[] = [];
const openApps: SideraApp[] = [];

function temporaryDirectory(prefix = 'sidera-fed-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(dir);
  return dir;
}

function createFakeCliBinary(dir: string, name = 'codex-stub'): string {
  const binPath = path.join(dir, name);
  writeFileSync(binPath, '#!/bin/sh\necho "codex 0.50.0"\n', { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

async function listenApp(workbench: SideraApp): Promise<{ readonly baseUrl: string; readonly port: number }> {
  await workbench.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = workbench.app.addresses().find((a) => typeof a !== 'string' && a.port > 0);
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve listening port.');
  }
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

async function openSseOnUrl(url: string, headers: Record<string, string> = {}): Promise<{
  readonly statusCode: number;
  readonly chunks: string[];
  readonly waitForText: (needle: string, timeoutMs?: number) => Promise<string>;
  readonly close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    const req = http.get(url, { headers }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        chunks.push(chunk);
      });
      resolve({
        statusCode: res.statusCode ?? 0,
        chunks,
        waitForText: async (needle: string, timeoutMs = 5_000) => {
          return waitFor(
            () => chunks.join(''),
            (text) => text.includes(needle),
            timeoutMs,
            `SSE chunk '${needle}'`
          );
        },
        close: () => {
          req.destroy();
          res.destroy();
        }
      });
    });
    req.once('error', reject);
  });
}

function scanSqliteAndWalForSecrets(dataDir: string, secrets: readonly string[]): void {
  const files = ['sidera.sqlite3', 'sidera.sqlite3-wal', 'sidera.sqlite3-shm'];
  for (const name of files) {
    const full = path.join(dataDir, name);
    if (!existsSync(full)) continue;
    const raw = readFileSync(full);
    for (const secret of secrets) {
      expect(raw.includes(Buffer.from(secret, 'utf8')), `Secret leaked in ${name}`).toBe(false);
    }
  }
}

afterEach(async () => {
  for (const app of openApps.splice(0).reverse()) {
    await app.close();
  }
  for (const dir of temporaryDirectories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('federation protocol, config, and pluggable transport', () => {
  it('decodes fragmented and coalesced frames with binary payloads and rejects invalid lengths', () => {
    const frames: Array<{ frame: FederationFrame; payload?: Buffer }> = [];
    const errors: Error[] = [];
    const decoder = new FederationFrameDecoder(
      (frame, payload) => frames.push({ frame, ...(payload ? { payload } : {}) }),
      (err) => errors.push(err)
    );

    const payloadBytes = Buffer.from([0, 1, 2, 3, 255, 254, 128]);
    const buf1 = encodeFederationFrame({ type: 'ping', ts: 42 });
    const buf2 = encodeFederationFrame(
      { type: 'http_res_chunk', streamId: 's1', payloadLength: payloadBytes.byteLength },
      payloadBytes
    );
    const combined = Buffer.concat([buf1, buf2]);

    for (let i = 0; i < combined.byteLength; i += 1) {
      decoder.push(combined.subarray(i, i + 1));
    }
    expect(errors).toHaveLength(0);
    expect(frames).toHaveLength(2);
    expect(frames[0]!.frame).toEqual({ type: 'ping', ts: 42 });
    expect(frames[1]!.frame.type).toBe('http_res_chunk');
    expect(frames[1]!.payload?.equals(payloadBytes)).toBe(true);

    const bad = Buffer.alloc(4);
    bad.writeUInt32BE(0, 0);
    decoder.push(bad);
    expect(errors).toHaveLength(1);
  });

  it('parses optional SIDERA_HUB_URL/SIDERA_HUB_ENROLL_TOKEN and supports pluggable WebRTC transport slot', async () => {
    expect(() => resolveServerConfig({ SIDERA_HUB_URL: 'ftp://bad.example' })).toThrow(SideraConfigError);
    expect(() => resolveServerConfig({ SIDERA_HUB_URL: 'http://user:pass@hub.local:4519' })).toThrow(
      SideraConfigError
    );
    expect(
      resolveServerConfig({
        SIDERA_HUB_URL: 'http://127.0.0.1:4519/',
        SIDERA_HUB_ENROLL_TOKEN: 'tok_123'
      })
    ).toMatchObject({
      hubUrl: 'http://127.0.0.1:4519',
      hubEnrollToken: 'tok_123'
    });

    const parsedServe = parseCliArgs([
      'serve',
      '--hub-url',
      'http://127.0.0.1:4519',
      '--enroll-token',
      'tok_cli_123'
    ]);
    expect(parsedServe.kind).toBe('command');
    if (parsedServe.kind === 'command') {
      expect(parsedServe.command).toBe('serve');
      expect(parsedServe.flags['--hub-url']).toBe('http://127.0.0.1:4519');
      expect(parsedServe.flags['--enroll-token']).toBe('tok_cli_123');
    }

    const webrtcAdapter: PeerTransportPort = {
      supportedKinds: ['webrtc_ice'],
      probe: async (candidate) => ({ ok: true, candidate, rttMs: 5 }),
      sendFile: async (req) => ({
        ok: true,
        routeUsed: 'webrtc_p2p',
        savedPath: null,
        sizeBytes: req.sizeBytes,
        sha256: req.sha256
      })
    };
    const selector = new PeerTransportSelector({ adapters: [webrtcAdapter] });
    const selected = await selector.selectBestEndpoint(
      [{ kind: 'webrtc_ice', address: 'peer-ice', url: 'webrtc://peer-ice' }],
      'ticket',
      200
    );
    expect(selected?.candidate.kind).toBe('webrtc_ice');
  });
});

describe('multi-machine federation Hub + Workers E2E', () => {
  it('enrolls workers with 0o600 config & zero plaintext DB secrets, proxies HTTP/SSE, preserves paired_device GUI guard, supports offline snapshots + outbox flush, P2P/relay transfers with 20GB quota guard, catalog sync, and revocation', async () => {
    const hubDir = temporaryDirectory('sidera-hub-');
    const dirA = temporaryDirectory('sidera-mac-a-');
    const dirB = temporaryDirectory('sidera-mac-b-');
    const dirC = temporaryDirectory('sidera-relay-c-');
    const projectDirA = temporaryDirectory('sidera-proj-a-');

    const binA = createFakeCliBinary(dirA);
    const binB = createFakeCliBinary(dirB);

    const hub = await createSideraApp({
      dataDir: hubDir,
      remoteAccessEnabled: true,
      federationAllowLoopbackPeers: true
    });
    openApps.push(hub);
    const hubEp = await listenApp(hub);

    const realAdapter = new HttpPeerTransportAdapter();
    let lastP2PTicket: string | undefined;
    let corruptNextPayload = false;
    const spyTransportAdapter: PeerTransportPort = {
      supportedKinds: realAdapter.supportedKinds,
      probe: (candidate, ticket, timeoutMs, signal) =>
        realAdapter.probe(candidate, ticket, timeoutMs, signal),
      sendFile: async (req) => {
        lastP2PTicket = req.ticket;
        if (!corruptNextPayload) {
          return realAdapter.sendFile(req);
        }
        corruptNextPayload = false;
        return realAdapter.sendFile({
          ...req,
          openStream: async function* () {
            let flipped = false;
            for await (const c of req.openStream()) {
              const buf = Buffer.from(Buffer.isBuffer(c) ? c : Buffer.from(c));
              if (!flipped && buf.byteLength > 0) {
                buf[0] = buf[0]! ^ 0xff;
                flipped = true;
              }
              yield buf;
            }
          }
        });
      }
    };

    let machineAApp = await createSideraApp({
      dataDir: dirA,
      projectRoots: [projectDirA],
      runtimeProbeVersion: async () => 'v0.50.0',
      federationAllowLoopbackPeers: true,
      federationTransportAdapters: [spyTransportAdapter]
    });
    openApps.push(machineAApp);
    await listenApp(machineAApp);

    // MachineB exposes one dead LAN port and one reachable overlay_ip port so Happy Eyeballs
    // selects overlay_p2p in <400ms with 0 relay bytes.
    let machineBPort = 0;
    const receivedSignalsOnB: Array<Extract<FederationFrame, { type: 'signal' }>> = [];
    const machineB = await createSideraApp({
      dataDir: dirB,
      runtimeProbeVersion: async () => 'v0.50.0',
      federationAllowLoopbackPeers: true,
      federationOnSignal: (frame) => {
        receivedSignalsOnB.push(frame);
      },
      federationEndpointProvider: (port): readonly PeerEndpointCandidate[] => {
        const p = port || machineBPort;
        return [
          { kind: 'lan', address: '127.0.0.1', url: 'http://127.0.0.1:1' },
          { kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${p}` }
        ];
      }
    });
    openApps.push(machineB);
    const bEp = await listenApp(machineB);
    machineBPort = bEp.port;
    machineB.federation.setListenPort(bEp.port);

    // MachineC exposes NO reachable P2P endpoints so MachineA -> MachineC falls back to hub_relay.
    const machineC = await createSideraApp({
      dataDir: dirC,
      runtimeProbeVersion: async () => 'v0.50.0',
      federationEndpointProvider: () => []
    });
    openApps.push(machineC);
    await listenApp(machineC);

    // 1. Auth guard on Hub: unauthenticated remote request must be rejected with 401 remote_auth_required.
    const unauthStatus = await fetch(`${hubEp.baseUrl}/api/federation/status`, {
      headers: { 'x-forwarded-for': '8.8.8.8' }
    });
    expect(unauthStatus.status).toBe(401);
    expect((await unauthStatus.json()).error).toBe('remote_auth_required');

    // Pair a remote phone device on Hub for paired_device tests.
    const pairingRes = await hub.app.inject({
      method: 'POST',
      url: '/api/remote/pairings',
      payload: { label: 'Test Phone' }
    });
    expect(pairingRes.statusCode).toBe(201);
    const pairingCode = pairingRes.json().data.pairingCode as string;
    const claimPairRes = await fetch(`${hubEp.baseUrl}/api/remote/pairings/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10'
      },
      body: JSON.stringify({ code: pairingCode })
    });
    expect(claimPairRes.status).toBe(200);
    const phoneCookie = claimPairRes.headers.get('set-cookie')!.split(';', 1)[0]!;

    // 2. Enroll MachineA, MachineB, and MachineC using one-time enrollment tokens.
    const enrARes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'MacA' }
    });
    expect(enrARes.statusCode).toBe(201);
    const enrAToken = enrARes.json().data.enrollmentToken as string;

    const connectARes = await machineAApp.app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      payload: { hubUrl: hubEp.baseUrl, enrollmentToken: enrAToken, machineLabel: 'MacA' }
    });
    expect(connectARes.statusCode).toBe(200);
    const connectABody = connectARes.json();
    expect(connectABody.ok).toBe(true);
    expect(connectABody.data.uplink.connected).toBe(true);
    expect(connectABody.data.uplink.hubUrl).toBe(hubEp.baseUrl);
    expect(JSON.stringify(connectABody)).not.toContain(enrAToken);

    // Check 0o600 federation-uplink.json and zero plaintext secrets in Hub SQLite/WAL.
    const uplinkPathA = path.join(dirA, 'federation-uplink.json');
    expect(existsSync(uplinkPathA)).toBe(true);
    expect(statSync(uplinkPathA).mode & 0o777).toBe(0o600);
    const persistedA = JSON.parse(readFileSync(uplinkPathA, 'utf8')) as {
      machineToken: string;
      hubMachineId: string;
    };
    expect(typeof persistedA.machineToken).toBe('string');
    expect(JSON.stringify(connectABody)).not.toContain(persistedA.machineToken);
    scanSqliteAndWalForSecrets(hubDir, [enrAToken, persistedA.machineToken]);

    // Reusing consumed enrollmentToken must fail 401.
    const reuseRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments/claim',
      payload: { enrollmentToken: enrAToken, machineId: 'mch_evil' }
    });
    expect(reuseRes.statusCode).toBe(401);
    expect(reuseRes.json().error).toBe('enrollment_invalid');

    const enrollAndConnect = async (target: SideraApp, label: string): Promise<void> => {
      const enr = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/enrollments',
        payload: { labelHint: label }
      });
      const token = enr.json().data.enrollmentToken as string;
      const res = await target.app.inject({
        method: 'POST',
        url: '/api/federation/uplink/connect',
        payload: { hubUrl: hubEp.baseUrl, enrollmentToken: token, machineLabel: label }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().data.uplink.connected).toBe(true);
    };

    await enrollAndConnect(machineB, 'MacB');
    await enrollAndConnect(machineC, 'NodeC');

    const machineAId = machineAApp.remoteAccess.getSettings().machineId;
    const machineBId = machineB.remoteAccess.getSettings().machineId;
    const machineCId = machineC.remoteAccess.getSettings().machineId;
    const hubMachineId = hub.remoteAccess.getSettings().machineId;

    const hubStatus = await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        [machineAId, machineBId, machineCId].every((id) =>
          d.machines.some(
            (m: { machineId: string; online: boolean; hasSnapshot: boolean }) =>
              m.machineId === id && m.online && m.hasSnapshot
          )
        ),
      5_000,
      'Hub sees all 3 workers online with snapshots'
    );
    expect(hubStatus.self.machineId).toBe(hubMachineId);
    expect(hubStatus.machines).toHaveLength(4);
    expect(
      hubStatus.machines.find((m: { machineId: string; label: string }) => m.machineId === machineAId)?.label
    ).toBe('MacA');
    expect(
      hubStatus.machines.find((m: { machineId: string; label: string }) => m.machineId === machineBId)?.label
    ).toBe('MacB');
    expect(
      hubStatus.machines.find((m: { machineId: string; label: string }) => m.machineId === machineCId)?.label
    ).toBe('NodeC');

    // G1-CR-05: Traversal dot-segments & encoded dot-segments on proxy wire path -> 400
    const rawHttpGet = (rawPath: string): Promise<{ statusCode: number; body: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: hubEp.port, path: rawPath }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => (text += c));
            res.once('end', () => {
              resolve({ statusCode: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> });
            });
          })
          .once('error', reject);
      });

    const badProxyDot = await rawHttpGet(`/api/m/${machineAId}/chats/../roles`);
    expect(badProxyDot.statusCode).toBe(400);
    expect(badProxyDot.body.error).toBe('invalid_request');

    const badProxyPct = await rawHttpGet(`/api/m/${machineAId}/chats/%2e%2e/roles`);
    expect(badProxyPct.statusCode).toBe(400);
    expect(badProxyPct.body.error).toBe('invalid_request');

    // 3. Seed runtime, config, role, skill, chat, and task-space on MachineA.
    const rtA = await machineAApp.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: binA
    });
    const cfgA = await machineAApp.modules.catalog.service.createRuntimeConfig({
      name: 'Codex Default',
      runtimeId: rtA.runtimeId
    });
    const skillRes = await machineAApp.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'deploy-helper',
      description: 'Portable deploy skill',
      ownership: { kind: 'shared' },
      configuration: { skillSlug: 'deploy-helper' }
    });
    const savedSkillA = await machineAApp.modules.catalog.service.saveResourcePackage(
      skillRes.resourceId,
      skillRes.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'sidera-skill-v1',
        files: [
          {
            path: 'SKILL.md',
            encoding: 'utf8',
            content:
              '---\nname: deploy-helper\ndescription: Portable deploy skill\n---\n# Deploy\nRun checks.\n'
          },
          {
            path: 'notes/checklist.md',
            encoding: 'utf8',
            content: '- Verify build\n'
          }
        ]
      }
    );
    const roleA = await machineAApp.modules.catalog.service.createRole({
      name: 'Federated Coder',
      description: 'Portable coder role',
      instructions: 'Be concise.',
      runtimeConfigId: cfgA.runtimeConfigId,
      avatar: 'pixel:coder',
      resources: [{ resourceId: savedSkillA.resourceId, revision: savedSkillA.revision }]
    });

    // Open SSE stream on Hub -> MachineA /api/m/:machineAId/ui-events
    const sse = await openSseOnUrl(`${hubEp.baseUrl}/api/m/${machineAId}/ui-events`);
    expect(sse.statusCode).toBe(200);
    await sse.waitForText(': connected');

    // Create chat via Hub proxy -> MachineA, expect real-time SSE event over tunnel!
    const createChatViaHub = await hub.app.inject({
      method: 'POST',
      url: `/api/m/${machineAId}/chats`,
      payload: {
        roleId: roleA.roleId,
        directory: projectDirA,
        title: 'Federated Task Chat'
      }
    });
    expect(createChatViaHub.statusCode).toBe(201);
    const chatAId = createChatViaHub.json().data.chatId as string;

    const sseBody = await sse.waitForText('chats.changed');
    expect(sseBody).toContain(chatAId);
    sse.close();

    // Send a message into chatA via Hub proxy -> MachineA
    const msgRes = await hub.app.inject({
      method: 'POST',
      url: `/api/m/${machineAId}/chats/${chatAId}/inputs`,
      payload: {
        inputId: randomUUID(),
        kind: 'message',
        text: 'Hello over federation tunnel'
      }
    });
    expect(msgRes.statusCode).toBe(202);

    // Paired device (remote phone) checks:
    // - allowed read: 200
    // - host GUI pick-path: 403 host_gui_action_local_only!
    // - local-apps: 200 { data: { apps: [] } }
    // - allowed cli route: 200; forbidden cli route: 403 cli_endpoint_local_only
    const phoneChats = await fetch(`${hubEp.baseUrl}/api/m/${machineAId}/chats`, {
      headers: { cookie: phoneCookie, 'x-forwarded-for': '203.0.113.10' }
    });
    expect(phoneChats.status).toBe(200);
    expect((await phoneChats.json()).data.some((c: { chatId: string }) => c.chatId === chatAId)).toBe(
      true
    );

    const phonePickPath = await fetch(`${hubEp.baseUrl}/api/m/${machineAId}/system/pick-path`, {
      method: 'POST',
      headers: {
        cookie: phoneCookie,
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.10'
      },
      body: JSON.stringify({ mode: 'directory' })
    });
    expect(phonePickPath.status).toBe(403);
    expect((await phonePickPath.json()).error).toBe('host_gui_action_local_only');

    const phoneLocalApps = await fetch(`${hubEp.baseUrl}/api/m/${machineAId}/local-apps`, {
      headers: { cookie: phoneCookie, 'x-forwarded-for': '203.0.113.10' }
    });
    expect(phoneLocalApps.status).toBe(200);
    expect(await phoneLocalApps.json()).toEqual({ data: { apps: [] } });

    const phoneAllowedCli = await fetch(
      `${hubEp.baseUrl}/api/m/${machineAId}/cli/worktrees/peer-bindings`,
      { headers: { cookie: phoneCookie, 'x-forwarded-for': '203.0.113.10' } }
    );
    expect(phoneAllowedCli.status).toBe(200);

    const phoneBlockedCli = await fetch(`${hubEp.baseUrl}/api/m/${machineAId}/cli/worktrees`, {
      headers: { cookie: phoneCookie, 'x-forwarded-for': '203.0.113.10' }
    });
    expect(phoneBlockedCli.status).toBe(403);
    expect((await phoneBlockedCli.json()).error.code).toBe('cli_endpoint_local_only');

    // Create a TaskSpace project on MachineA so task-space/summaries & board are in snapshot!
    const demandOnA = await machineAApp.app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      payload: {
        project: projectDirA,
        title: 'Initial Demand',
        briefMarkdown: 'Seed task space project'
      }
    });
    expect(demandOnA.statusCode).toBe(201);
    const projectKeyA = demandOnA.json().data.projectKey as string;

    // 4. Push fresh snapshot, close MachineA, and test offline snapshot fallback + Outbox!
    await machineAApp.federation.uplink.pushSnapshotNow();
    await new Promise((r) => setTimeout(r, 80));
    await machineAApp.close();
    openApps.splice(openApps.indexOf(machineAApp), 1);

    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        d.machines.find((m: { machineId: string }) => m.machineId === machineAId)?.online === false,
      4_000,
      'MachineA goes offline'
    );

    const offlineReadRoutes = [
      `chats?includeArchived=1`,
      `chats/${chatAId}/records`,
      `chats/${chatAId}/inputs?limit=200&afterOrder=0`,
      `chats/${chatAId}/attachments`,
      `chats/${chatAId}/workspace`,
      `roles?includeArchived=true`,
      `runtime-configs?includeArchived=true`,
      `runtimes`,
      `resources?includeArchived=true`,
      `credentials?includeRevoked=true`,
      `memory-connections?includeArchived=true`,
      `local-apps`,
      `task-space/summaries`,
      `task-space/board?project=${encodeURIComponent(projectKeyA)}`,
      `cli/worktrees/peer-bindings`,
      `cli/orchestration/inbox?chatId=${chatAId}`
    ];
    for (const route of offlineReadRoutes) {
      const res = await hub.app.inject({
        method: 'GET',
        url: `/api/m/${machineAId}/${route}`
      });
      expect(res.statusCode, `Offline GET ${route}`).toBe(200);
      expect(res.headers['x-sidera-machine-offline'], `Header on ${route}`).toBe('snapshot');
      expect(typeof res.headers['x-sidera-snapshot-at']).toBe('string');
    }

    const offlineCreds = (
      await hub.app.inject({ method: 'GET', url: `/api/m/${machineAId}/credentials` })
    ).json();
    expect(offlineCreds).toEqual({ data: [] });

    const offlineInputs = (
      await hub.app.inject({ method: 'GET', url: `/api/m/${machineAId}/chats/${chatAId}/inputs` })
    ).json();
    expect(offlineInputs).toEqual({ data: [] });

    const offlineAttachments = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/m/${machineAId}/chats/${chatAId}/attachments`
      })
    ).json();
    expect(offlineAttachments).toEqual({ data: [] });

    // G1-CR-05: Malformed percent encoding on offline route must return 400 (never 500).
    const badOfflinePct = await hub.app.inject({
      method: 'GET',
      url: `/api/m/${machineAId}/chats/%zz`
    });
    expect(badOfflinePct.statusCode).toBe(400);

    const badOfflineDoublePct = await rawHttpGet(`/api/m/${machineAId}/chats/%25zz`);
    expect(badOfflineDoublePct.statusCode).toBe(400);
    expect(badOfflineDoublePct.body.error).toBe('invalid_request');

    const offlineRuntimes = (
      await hub.app.inject({ method: 'GET', url: `/api/m/${machineAId}/runtimes` })
    ).json();
    expect(Array.isArray(offlineRuntimes.data)).toBe(true);
    expect(offlineRuntimes.preferences).toBeDefined();

    // Offline mutation rejected cleanly with 503 machine_offline_readonly.
    const offlineWrite = await hub.app.inject({
      method: 'POST',
      url: `/api/m/${machineAId}/chats`,
      payload: { roleId: roleA.roleId }
    });
    expect(offlineWrite.statusCode).toBe(503);
    expect(offlineWrite.json().error).toBe('machine_offline_readonly');

    // Enqueue offline outbox items (valid chat_message, failing chat_message, valid demand_create).
    const outboxMsgRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/outbox',
      payload: {
        machineId: machineAId,
        kind: 'chat_message',
        chatId: chatAId,
        text: 'Queued while MacA asleep'
      }
    });
    expect(outboxMsgRes.statusCode).toBe(201);
    expect(outboxMsgRes.json().data.item.status).toBe('queued');

    const outboxBadRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/outbox',
      payload: {
        machineId: machineAId,
        kind: 'chat_message',
        chatId: randomUUID(),
        text: 'Will fail cleanly without blocking queue'
      }
    });
    expect(outboxBadRes.statusCode).toBe(201);

    const outboxDemandRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/outbox',
      payload: {
        machineId: machineAId,
        kind: 'demand_create',
        projectKey: projectKeyA,
        title: 'Offline Queued Demand',
        summary: 'Created while offline'
      }
    });
    expect(outboxDemandRes.statusCode).toBe(201);

    // Restart MachineA on same dataDir -> auto-connects using persisted federation-uplink.json and flushes outbox!
    machineAApp = await createSideraApp({
      dataDir: dirA,
      projectRoots: [projectDirA],
      runtimeProbeVersion: async () => 'v0.50.0',
      federationAllowLoopbackPeers: true,
      federationTransportAdapters: [spyTransportAdapter]
    });
    openApps.push(machineAApp);
    await listenApp(machineAApp);

    const flushedItems = await waitFor(
      async () =>
        (
          await hub.app.inject({
            method: 'GET',
            url: `/api/federation/outbox?machineId=${machineAId}`
          })
        ).json().data.items as Array<{ status: string; kind: string; errorMessage: string | null }>,
      (items) => items.every((i) => i.status !== 'queued'),
      6_000,
      'Outbox flushed on MachineA reconnect'
    );
    expect(flushedItems[0]!.status).toBe('delivered');
    expect(flushedItems[1]!.status).toBe('failed');
    expect(flushedItems[1]!.errorMessage).toBeTruthy();
    expect(flushedItems[2]!.status).toBe('delivered');

    // G1-QA-01: Restart reconnect hello preserves custom machineLabel ('MacA') rather than os.hostname().
    const statusAfterReconnect = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data;
    expect(
      statusAfterReconnect.machines.find((m: { machineId: string }) => m.machineId === machineAId)?.label
    ).toBe('MacA');

    const recordsAfterFlush = await machineAApp.modules.chat.service.records(chatAId, 0, 100);
    expect(
      recordsAfterFlush.records.some(
        (r) =>
          r.kind === 'input.submitted' && JSON.stringify(r.data).includes('Queued while MacA asleep')
      )
    ).toBe(true);
    const boardAfterFlush = (
      await hub.app.inject({
        method: 'GET',
        url: `/api/m/${machineAId}/task-space/board?project=${encodeURIComponent(projectKeyA)}`
      })
    ).json().data;
    expect(
      boardAfterFlush.demands.some((d: { title: string }) => d.title === 'Offline Queued Demand')
    ).toBe(true);

    // 5. Catalog sync MachineA -> MachineB!
    await machineB.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: binB
    });

    const syncRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog-sync',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        skillIds: [savedSkillA.resourceId],
        roleIds: [roleA.roleId]
      }
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().data.syncedSkills).toBe(1);
    expect(syncRes.json().data.syncedRoles).toBe(1);

    const rolesOnB = await machineB.modules.catalog.service.listRoles();
    const syncedRoleOnB = rolesOnB.find((r) => r.name === 'Federated Coder');
    expect(syncedRoleOnB).toBeDefined();
    expect(syncedRoleOnB!.instructions).toBe('Be concise.');
    expect(syncedRoleOnB!.runtimeConfigId).not.toBe(cfgA.runtimeConfigId);
    expect(syncedRoleOnB!.resources).toHaveLength(1);

    // 6. Dual-Plane P2P File Transfer + Security + 20GB Quota Guard!
    const artifactContent = Buffer.from('federated-p2p-binary-payload-hello-world-2026', 'utf8');
    const artifactSha256 = createHash('sha256').update(artifactContent).digest('hex');
    writeFileSync(path.join(projectDirA, 'artifact.bin'), artifactContent);
    const outsideSecretFile = path.join(dirA, 'outside-secret.txt');
    writeFileSync(outsideSecretFile, 'do-not-leak');
    symlinkSync(outsideSecretFile, path.join(projectDirA, 'symlink-escape.txt'));

    // 6a. P2P Direct (dead LAN falls back via Happy Eyeballs -> overlay_p2p, 0 relayTransferBytes!)
    const p2pRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin'
      }
    });
    expect(p2pRes.statusCode).toBe(201);
    const p2pTransfer = p2pRes.json().data.transfer;
    expect(p2pTransfer.routeUsed).toBe('overlay_p2p');
    expect(p2pTransfer.sizeBytes).toBe(artifactContent.byteLength);
    expect(p2pTransfer.sha256).toBe(artifactSha256);
    expect(p2pTransfer.savedPath).toContain(`${path.sep}inbox${path.sep}MacA${path.sep}`);
    expect(readFileSync(p2pTransfer.savedPath).equals(artifactContent)).toBe(true);
    expect(statSync(p2pTransfer.savedPath).mode & 0o777).toBe(0o600);

    const statusAfterP2P = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data;
    expect(statusAfterP2P.traffic.relayTransferBytes).toBe(0);
    expect(statusAfterP2P.traffic.p2pTransferBytes).toBe(artifactContent.byteLength);

    // Collision auto-renaming (-1)
    const p2pRes2 = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin'
      }
    });
    expect(p2pRes2.statusCode).toBe(201);
    expect(path.basename(p2pRes2.json().data.transfer.savedPath)).toBe('artifact-1.bin');

    // P2P ticket replay protection (403 p2p_ticket_replayed) & SHA-256 mismatch (400 p2p_payload_mismatch)
    expect(typeof lastP2PTicket).toBe('string');
    const replayRes = await fetch(`${bEp.baseUrl}/api/federation/p2p-receive`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'x-sidera-p2p-ticket': lastP2PTicket!
      },
      body: artifactContent
    });
    expect(replayRes.status).toBe(403);
    expect((await replayRes.json()).error).toBe('p2p_ticket_replayed');

    corruptNextPayload = true;
    const mismatchRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin'
      }
    });
    expect(mismatchRes.statusCode).toBe(400);
    expect(mismatchRes.json().error).toBe('p2p_payload_mismatch');

    // G1-CR-02: Even after 400 p2p_payload_mismatch, the ticket is consumed and cannot be replayed.
    const replayAfterMismatch = await fetch(`${bEp.baseUrl}/api/federation/p2p-receive`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'x-sidera-p2p-ticket': lastP2PTicket!
      },
      body: artifactContent
    });
    expect(replayAfterMismatch.status).toBe(403);
    expect((await replayAfterMismatch.json()).error).toBe('p2p_ticket_replayed');

    // WebRTC signaling frame relay: MachineA -> Hub -> MachineB
    expect(
      machineAApp.federation.uplink.sendSignal({
        signalId: 'sig-webrtc-1',
        targetMachineId: machineBId,
        kind: 'offer',
        payload: { sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n' }
      })
    ).toBe(true);
    await waitFor(
      () => receivedSignalsOnB,
      (signals) => signals.some((s) => s.signalId === 'sig-webrtc-1'),
      4_000,
      'WebRTC signal forwarded MachineA -> Hub -> MachineB'
    );
    expect(receivedSignalsOnB[0]!.fromMachineId).toBe(machineAId);
    expect(receivedSignalsOnB[0]!.kind).toBe('offer');

    // Path traversal & symlink rejection
    const traversalRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourceChatId: chatAId,
        sourcePath: '../../evil'
      }
    });
    expect(traversalRes.statusCode).toBe(400);

    const symlinkTransferRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourceChatId: chatAId,
        sourcePath: 'symlink-escape.txt'
      }
    });
    expect(symlinkTransferRes.statusCode).toBe(403);

    const outsideRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineBId,
        sourcePath: '/etc/passwd'
      }
    });
    expect(outsideRes.statusCode).toBe(403);

    const badBrowserFilename = await fetch(
      `${hubEp.baseUrl}/api/federation/transfers?toMachineId=${machineBId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-filename': encodeURIComponent('../../evil'),
          'x-confirm-relay': '0'
        },
        body: Buffer.from('x')
      }
    );
    expect(badBrowserFilename.status).toBe(400);

    // Forged P2P ticket must be rejected with 403!
    const forgedPing = await machineB.app.inject({
      method: 'GET',
      url: '/api/federation/p2p-ping',
      headers: { 'x-sidera-p2p-ticket': 'forged.ticket' }
    });
    expect(forgedPing.statusCode).toBe(403);

    const forgedReceive = await fetch(`${bEp.baseUrl}/api/federation/p2p-receive`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        'x-sidera-p2p-ticket': 'forged.ticket'
      },
      body: Buffer.from('evil')
    });
    expect(forgedReceive.status).toBe(403);

    // 6b. MachineA -> MachineC (no P2P candidates) auto hub_relay, then 409 soft threshold & confirmRelay, then 429 hard cap!
    const smallMachineRelay = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineCId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin'
      }
    });
    expect(smallMachineRelay.statusCode).toBe(201);
    const machineRelayTransfer = smallMachineRelay.json().data.transfer;
    expect(machineRelayTransfer.routeUsed).toBe('hub_relay');
    expect(readFileSync(machineRelayTransfer.savedPath).equals(artifactContent)).toBe(true);

    const currentTraffic = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data.traffic;
    expect(currentTraffic.relayTransferBytes).toBe(artifactContent.byteLength);

    // Lower softSingleLimitBytes to 10 bytes and hardMonthlyLimitBytes to +60 bytes remaining.
    const patchLimits = await hub.app.inject({
      method: 'PATCH',
      url: '/api/federation/traffic-limits',
      payload: {
        softSingleLimitBytes: 10,
        hardMonthlyLimitBytes: currentTraffic.relayTotalBytes + 60
      }
    });
    expect(patchLimits.statusCode).toBe(200);

    // MachineA -> MachineC (45 bytes > 10 soft limit) without confirmRelay -> 409 relay_confirmation_required
    const machineNeedConfirm = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineCId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin'
      }
    });
    expect(machineNeedConfirm.statusCode).toBe(409);
    expect(machineNeedConfirm.json().error).toBe('relay_confirmation_required');
    expect(machineNeedConfirm.json().sizeBytes).toBe(artifactContent.byteLength);

    // Confirm via confirmRelay: true -> 201 hub_relay succeeds!
    const machineConfirmed = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: {
        fromMachineId: machineAId,
        toMachineId: machineCId,
        sourceChatId: chatAId,
        sourcePath: 'artifact.bin',
        confirmRelay: true
      }
    });
    expect(machineConfirmed.statusCode).toBe(201);

    // Browser octet-stream upload > remaining quota -> 429 monthly_relay_quota_exceeded!
    const quotaExceededRes = await fetch(
      `${hubEp.baseUrl}/api/federation/transfers?toMachineId=${machineCId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-filename': encodeURIComponent('too-much.bin'),
          'x-confirm-relay': '1'
        },
        body: Buffer.alloc(40, 0x62)
      }
    );
    expect(quotaExceededRes.status).toBe(429);
    expect((await quotaExceededRes.json()).error).toBe('monthly_relay_quota_exceeded');

    // Raise monthly limit back up, verify transfer history, and also test 429 on /api/m/:machineId/* when at 0 remaining quota.
    await hub.app.inject({
      method: 'PATCH',
      url: '/api/federation/traffic-limits',
      payload: { hardMonthlyLimitBytes: 1 }
    });
    const proxyBlockedByQuota = await hub.app.inject({
      method: 'GET',
      url: `/api/m/${machineAId}/chats`
    });
    expect(proxyBlockedByQuota.statusCode).toBe(429);
    expect(proxyBlockedByQuota.json().error).toBe('monthly_relay_quota_exceeded');

    await hub.app.inject({
      method: 'PATCH',
      url: '/api/federation/traffic-limits',
      payload: { hardMonthlyLimitBytes: 19_327_352_832 }
    });
    const transferList = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/transfers' })
    ).json().data.items;
    expect(transferList.length).toBeGreaterThanOrEqual(4);

    // 7. Revoke MachineA -> disconnects tunnel immediately and denies proxy access.
    const revokeRes = await hub.app.inject({
      method: 'DELETE',
      url: `/api/federation/machines/${machineAId}`
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().data.revoked).toBe(true);

    const afterRevokeProxy = await hub.app.inject({
      method: 'GET',
      url: `/api/m/${machineAId}/chats`
    });
    expect(afterRevokeProxy.statusCode).toBe(404);
    expect(afterRevokeProxy.json().error).toBe('machine_not_found');

    // MachineA disconnect uplink cleans up federation-uplink.json cleanly.
    const delUplink = await machineAApp.app.inject({
      method: 'DELETE',
      url: '/api/federation/uplink'
    });
    expect(delUplink.statusCode).toBe(200);
    expect(delUplink.json().data.uplink.configured).toBe(false);
    expect(existsSync(uplinkPathA)).toBe(false);
  }, 40_000);

  it('auto-enrolls a worker via launchSidera hubUrl and hubEnrollToken startup options', async () => {
    const hubDir = temporaryDirectory('sidera-auto-hub-');
    const workerDir = temporaryDirectory('sidera-auto-worker-');
    const hub = await createSideraApp({
      dataDir: hubDir,
      federationAllowLoopbackPeers: true
    });
    openApps.push(hub);
    const hubEp = await listenApp(hub);

    const enr = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'AutoEnrolledWorker' }
    });
    expect(enr.statusCode).toBe(201);
    const enrollToken = enr.json().data.enrollmentToken as string;

    const worker = await launchSidera({
      dataDir: workerDir,
      host: '127.0.0.1',
      port: 0,
      hubUrl: hubEp.baseUrl,
      hubEnrollToken: enrollToken,
      autoSyncRuntimesOnStart: false,
      runtimeNativeHistoricalUsage: { enabled: false, homeDir: workerDir }
    });
    openApps.push(worker);

    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        d.machines.some(
          (m: { isSelf: boolean; label: string; online: boolean }) =>
            !m.isSelf && m.label === 'AutoEnrolledWorker' && m.online === true
        ),
      5_000,
      'Worker auto-enrolled via launchSidera with preserved labelHint'
    );
    expect(worker.federation.getStatus().uplink.connected).toBe(true);
    expect(existsSync(path.join(workerDir, 'federation-uplink.json'))).toBe(true);
  }, 15_000);
});

describe('federation R2 security, lifecycle, and concurrency regressions', () => {
  it('G1-CR-01 & G1-CR-04: isolates sensitive home paths, .git, and dataDir under defaultHomeProjectRoot: true and maps ENOENT cleanly', async () => {
    const fakeHome = temporaryDirectory('sidera-fake-home-');
    const hubDir = temporaryDirectory('sidera-r2-hub-');
    const workerDataDir = path.join(fakeHome, '.sidera-data');
    mkdirSync(path.join(fakeHome, '.ssh'), { recursive: true, mode: 0o700 });
    mkdirSync(path.join(fakeHome, 'repo', '.git'), { recursive: true, mode: 0o755 });
    mkdirSync(path.join(fakeHome, 'workspace'), { recursive: true, mode: 0o755 });
    mkdirSync(workerDataDir, { recursive: true, mode: 0o700 });

    const sshKeyPath = path.join(fakeHome, '.ssh', 'id_ed25519');
    const gitCfgPath = path.join(fakeHome, 'repo', '.git', 'config');
    const demoFilePath = path.join(fakeHome, 'workspace', 'demo.txt');
    writeFileSync(sshKeyPath, 'PRIVATE KEY STUB', { mode: 0o600 });
    writeFileSync(gitCfgPath, '[core]\n\trepositoryformatversion = 0\n');
    writeFileSync(demoFilePath, 'safe workspace content');

    const prevHome = process.env.HOME;
    let hub: SideraApp;
    let worker: SideraApp;
    try {
      process.env.HOME = fakeHome;
      hub = await createSideraApp({
        dataDir: hubDir,
        federationAllowLoopbackPeers: true
      });
      openApps.push(hub);
      const hubEp = await listenApp(hub);

      worker = await createSideraApp({
        dataDir: workerDataDir,
        defaultHomeProjectRoot: true,
        runtimeProbeVersion: async () => 'v0.50.0',
        federationAllowLoopbackPeers: true
      });
      openApps.push(worker);
      await listenApp(worker);

      const enr = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/enrollments',
        payload: { labelHint: 'DefaultHomeWorker' }
      });
      expect(enr.statusCode).toBe(201);
      const connectRes = await worker.app.inject({
        method: 'POST',
        url: '/api/federation/uplink/connect',
        payload: { hubUrl: hubEp.baseUrl, enrollmentToken: enr.json().data.enrollmentToken }
      });
      expect(connectRes.statusCode).toBe(200);

      const hubId = hub.remoteAccess.getSettings().machineId;
      const workerId = worker.remoteAccess.getSettings().machineId;
      await waitFor(
        async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
        (d) =>
          d.machines.some(
            (m: { machineId: string; online: boolean }) => m.machineId === workerId && m.online
          ),
        4_000,
        'DefaultHomeWorker online'
      );

      for (const forbiddenSource of [
        sshKeyPath,
        gitCfgPath,
        path.join(workerDataDir, 'federation-uplink.json'),
        path.join(workerDataDir, 'sidera.sqlite3')
      ]) {
        const res = await hub.app.inject({
          method: 'POST',
          url: '/api/federation/transfers',
          payload: {
            fromMachineId: workerId,
            toMachineId: hubId,
            sourcePath: forbiddenSource
          }
        });
        expect(res.statusCode, `Expected 403 for ${forbiddenSource}`).toBe(403);
        expect(res.json().error).toBe('project_not_authorized');
      }

      // Allowed path inside <fakeHome>/workspace succeeds!
      const okRes = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/transfers',
        payload: {
          fromMachineId: workerId,
          toMachineId: hubId,
          sourcePath: demoFilePath
        }
      });
      expect(okRes.statusCode).toBe(201);
      expect(readFileSync(okRes.json().data.transfer.savedPath, 'utf8')).toBe('safe workspace content');

      // Missing file returns structured 404 instead of throwing raw ENOENT 500.
      const missingViaApi = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/transfers',
        payload: {
          fromMachineId: workerId,
          toMachineId: hubId,
          sourcePath: path.join(fakeHome, 'workspace', 'deleted.txt')
        }
      });
      expect(missingViaApi.statusCode).toBe(404);
      expect(missingViaApi.json().error).toBe('workspace_path_not_found');
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  }, 20_000);

  it('G1-CR-02: blocks concurrent duplicate P2P ticket PUTs atomically and isolates relay fallback tickets', async () => {
    const hubDir = temporaryDirectory('sidera-p2p-conc-hub-');
    const receiverDir = temporaryDirectory('sidera-p2p-conc-rx-');
    const srcDir = temporaryDirectory('sidera-p2p-conc-src-');
    const srcFile = path.join(srcDir, 'sample.bin');
    const content = Buffer.from('concurrent-replay-test-payload', 'utf8');
    writeFileSync(srcFile, content);

    let capturedTicket = '';
    const realHttp = new HttpPeerTransportAdapter();
    let failP2pWith502 = false;
    const racingAdapter: PeerTransportPort = {
      supportedKinds: realHttp.supportedKinds,
      probe: (c, t, ms, sig) => realHttp.probe(c, t, ms, sig),
      sendFile: async (req) => {
        capturedTicket = req.ticket;
        if (failP2pWith502) {
          const rxUrl = new URL('/api/federation/p2p-receive', req.candidate.url).toString();
          await fetch(rxUrl, {
            method: 'PUT',
            headers: {
              'content-type': 'application/octet-stream',
              'x-sidera-p2p-ticket': req.ticket
            },
            body: Buffer.from('corrupt')
          });
          return {
            ok: false,
            routeUsed: 'overlay_p2p',
            savedPath: null,
            sizeBytes: req.sizeBytes,
            sha256: req.sha256,
            statusCode: 502,
            error: 'p2p_midflight_drop',
            message: 'Simulated 502 after ticket reached receiver'
          };
        }
        return realHttp.sendFile(req);
      }
    };

    const hub = await createSideraApp({
      dataDir: hubDir,
      projectRoots: [srcDir],
      federationAllowLoopbackPeers: true,
      federationTransportAdapters: [racingAdapter]
    });
    openApps.push(hub);
    const hubEp = await listenApp(hub);

    let rxPort = 0;
    const receiver = await createSideraApp({
      dataDir: receiverDir,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) => [
        { kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port || rxPort}` }
      ]
    });
    openApps.push(receiver);
    const rxEp = await listenApp(receiver);
    rxPort = rxEp.port;
    receiver.federation.setListenPort(rxEp.port);

    const enr = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'ConcurrentRx' }
    });
    const rxConnect = await receiver.app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      payload: {
        hubUrl: hubEp.baseUrl,
        enrollmentToken: enr.json().data.enrollmentToken
      }
    });
    expect(rxConnect.statusCode).toBe(200);

    const rxId = receiver.remoteAccess.getSettings().machineId;
    const hubId = hub.remoteAccess.getSettings().machineId;
    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        d.machines.some((m: { machineId: string; online: boolean }) => m.machineId === rxId && m.online),
      4_000,
      'ConcurrentRx online'
    );

    let concurrentOutcomes: Array<{ status: number; error?: string }> = [];
    const raceAdapterHub = await createSideraApp({
      dataDir: temporaryDirectory('sidera-race-hub-'),
      projectRoots: [srcDir],
      federationAllowLoopbackPeers: true,
      federationTransportAdapters: [
        {
          supportedKinds: ['overlay_ip', 'lan'],
          probe: (c, t, ms, sig) => realHttp.probe(c, t, ms, sig),
          sendFile: async (req) => {
            const slowBodyA = new ReadableStream<Uint8Array>({
              async start(ctrl) {
                ctrl.enqueue(content.subarray(0, 8));
                await new Promise((r) => setTimeout(r, 80));
                ctrl.enqueue(content.subarray(8));
                ctrl.close();
              }
            });
            const rxUrl = new URL('/api/federation/p2p-receive', req.candidate.url).toString();
            const [resA, resB] = await Promise.all([
              fetch(rxUrl, {
                method: 'PUT',
                // @ts-expect-error duplex required in undici for ReadableStream bodies
                duplex: 'half',
                headers: {
                  'content-type': 'application/octet-stream',
                  'content-length': String(content.byteLength),
                  'x-sidera-p2p-ticket': req.ticket,
                  'x-filename': encodeURIComponent(req.fileName)
                },
                body: slowBodyA
              }),
              fetch(rxUrl, {
                method: 'PUT',
                headers: {
                  'content-type': 'application/octet-stream',
                  'x-sidera-p2p-ticket': req.ticket,
                  'x-filename': encodeURIComponent(req.fileName)
                },
                body: content
              })
            ]);
            const bodyA = (await resA.json()) as {
              ok?: boolean;
              error?: string;
              data?: { savedPath?: string; sizeBytes?: number; sha256?: string };
            };
            const bodyB = (await resB.json()) as {
              ok?: boolean;
              error?: string;
              data?: { savedPath?: string; sizeBytes?: number; sha256?: string };
            };
            concurrentOutcomes = [
              { status: resA.status, ...(bodyA.error ? { error: bodyA.error } : {}) },
              { status: resB.status, ...(bodyB.error ? { error: bodyB.error } : {}) }
            ];
            const winner = resA.status === 200 ? bodyA : bodyB;
            return {
              ok: true,
              routeUsed: 'overlay_p2p',
              savedPath: winner.data?.savedPath ?? null,
              sizeBytes: winner.data?.sizeBytes ?? req.sizeBytes,
              sha256: winner.data?.sha256 ?? req.sha256,
              statusCode: 200
            };
          }
        }
      ]
    });
    openApps.push(raceAdapterHub);
    const raceEp = await listenApp(raceAdapterHub);

    const rxDir2 = temporaryDirectory('sidera-p2p-conc-rx2-');
    let rx2Port = 0;
    const rx2 = await createSideraApp({
      dataDir: rxDir2,
      federationAllowLoopbackPeers: true,
      federationEndpointProvider: (port) => [
        { kind: 'overlay_ip', address: '127.0.0.1', url: `http://127.0.0.1:${port || rx2Port}` }
      ]
    });
    openApps.push(rx2);
    const rx2Ep = await listenApp(rx2);
    rx2Port = rx2Ep.port;
    rx2.federation.setListenPort(rx2Ep.port);

    const enr2 = await raceAdapterHub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'RaceRx' }
    });
    await rx2.app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      payload: {
        hubUrl: raceEp.baseUrl,
        enrollmentToken: enr2.json().data.enrollmentToken
      }
    });
    const rx2Id = rx2.remoteAccess.getSettings().machineId;
    const raceHubId = raceAdapterHub.remoteAccess.getSettings().machineId;
    await waitFor(
      async () =>
        (await raceAdapterHub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        d.machines.some((m: { machineId: string; online: boolean }) => m.machineId === rx2Id && m.online),
      4_000,
      'RaceRx online'
    );

    const raceTransfer = await raceAdapterHub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: { fromMachineId: raceHubId, toMachineId: rx2Id, sourcePath: srcFile }
    });
    expect(raceTransfer.statusCode).toBe(201);
    expect(concurrentOutcomes.map((o) => o.status).sort((a, b) => a - b)).toEqual([200, 403]);
    expect(concurrentOutcomes.find((o) => o.status === 403)?.error).toBe('p2p_ticket_replayed');
    const savedRaceDir = path.dirname(raceTransfer.json().data.transfer.savedPath as string);
    expect(readdirSync(savedRaceDir)).toHaveLength(1);

    failP2pWith502 = true;
    const fallbackRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/transfers',
      payload: { fromMachineId: hubId, toMachineId: rxId, sourcePath: srcFile }
    });
    expect(fallbackRes.statusCode).toBe(201);
    expect(fallbackRes.json().data.transfer.routeUsed).toBe('hub_relay');
    expect(capturedTicket).not.toBe('');
  }, 20_000);

  it('G1-CR-03: handles mid-relay target disconnect with zero UnhandledPromiseRejection and aborts source', async () => {
    const hubDir = temporaryDirectory('sidera-r2-cr03-hub-');
    const srcDir = temporaryDirectory('sidera-r2-cr03-src-');
    const tgtDir = temporaryDirectory('sidera-r2-cr03-tgt-');
    const workDir = temporaryDirectory('sidera-r2-cr03-proj-');
    writeFileSync(path.join(workDir, 'large.bin'), Buffer.alloc(4 * 1024 * 1024, 0x41));

    const hub = await createSideraApp({
      dataDir: hubDir,
      federationAllowLoopbackPeers: true
    });
    openApps.push(hub);
    const hubEp = await listenApp(hub);

    const src = await createSideraApp({
      dataDir: srcDir,
      projectRoots: [workDir],
      runtimeProbeVersion: async () => 'v0.50.0',
      federationEndpointProvider: () => []
    });
    openApps.push(src);
    await listenApp(src);

    const tgt = await createSideraApp({
      dataDir: tgtDir,
      runtimeProbeVersion: async () => 'v0.50.0',
      federationEndpointProvider: () => []
    });
    openApps.push(tgt);
    await listenApp(tgt);

    const enroll = async (app: SideraApp, label: string): Promise<string> => {
      const enr = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/enrollments',
        payload: { labelHint: label }
      });
      await app.app.inject({
        method: 'POST',
        url: '/api/federation/uplink/connect',
        payload: { hubUrl: hubEp.baseUrl, enrollmentToken: enr.json().data.enrollmentToken }
      });
      return app.remoteAccess.getSettings().machineId;
    };
    const srcId = await enroll(src, 'RelaySrc');
    const tgtId = await enroll(tgt, 'RelayTgt');
    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d) =>
        [srcId, tgtId].every((id) =>
          d.machines.some((m: { machineId: string; online: boolean }) => m.machineId === id && m.online)
        ),
      4_000,
      'RelaySrc and RelayTgt online'
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const transferPromise = hub.app.inject({
        method: 'POST',
        url: '/api/federation/transfers',
        payload: {
          fromMachineId: srcId,
          toMachineId: tgtId,
          sourcePath: path.join(workDir, 'large.bin'),
          confirmRelay: true
        }
      });
      await new Promise((r) => setTimeout(r, 15));
      await tgt.close();
      openApps.splice(openApps.indexOf(tgt), 1);

      const res = await transferPromise;
      expect([502, 503]).toContain(res.statusCode);
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandled).toHaveLength(0);

      const pingSrc = await hub.app.inject({
        method: 'GET',
        url: `/api/m/${srcId}/chats`
      });
      expect(pingSrc.statusCode).toBe(200);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 20_000);

  it('G1-CR-04: aborts hanging outbound tunnel upgrade handshake cleanly on app.close()', async () => {
    const heldSockets: net.Socket[] = [];
    const hangingServer = net.createServer((sock) => {
      heldSockets.push(sock);
      sock.resume();
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const addr = hangingServer.address() as net.AddressInfo;

    const workerDir = temporaryDirectory('sidera-r2-cr04-worker-');
    writeFileSync(
      path.join(workerDir, 'federation-uplink.json'),
      JSON.stringify({
        hubUrl: `http://127.0.0.1:${addr.port}`,
        machineToken: 'tok_pending_handshake',
        hubMachineId: 'mch_hub_stub',
        hubMachineLabel: 'HangingHub',
        enabled: true,
        enrolledAt: new Date().toISOString()
      }),
      { mode: 0o600 }
    );

    const worker = await createSideraApp({
      dataDir: workerDir,
      runtimeProbeVersion: async () => 'v0.50.0'
    });
    try {
      await listenApp(worker);
      await waitFor(
        () => heldSockets.length,
        (n) => n >= 1,
        3_000,
        'Hanging upgrade socket connected'
      );

      const startMs = Date.now();
      await worker.close();
      expect(Date.now() - startMs).toBeLessThan(2_000);
    } finally {
      for (const s of heldSockets) s.destroy();
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
    }
  }, 15_000);
});

describe('Wave H fleet panorama, identity sync, single-hop proxy, and conditional distribution', () => {
  async function setupFleetNode(dataDir: string, extra: Record<string, unknown> = {}): Promise<{
    readonly app: SideraApp;
    readonly baseUrl: string;
    readonly port: number;
  }> {
    const app = await createSideraApp({
      dataDir,
      runtimeProbeVersion: async () => 'v0.50.0',
      federationAllowLoopbackPeers: true,
      ...extra
    } as Parameters<typeof createSideraApp>[0]);
    openApps.push(app);
    const ep = await listenApp(app);
    return { app, baseUrl: ep.baseUrl, port: ep.port };
  }

  async function connectSpoke(
    hub: { readonly app: SideraApp; readonly baseUrl: string },
    label: string,
    extra: Record<string, unknown> = {}
  ): Promise<{
    readonly app: SideraApp;
    readonly id: string;
    readonly dir: string;
    readonly baseUrl: string;
    readonly port: number;
  }> {
    const dir = temporaryDirectory(`sidera-waveh-${label.toLowerCase()}-`);
    const node = await setupFleetNode(dir, extra);
    const enr = await hub.app.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: label }
    });
    expect(enr.statusCode).toBe(201);
    const res = await node.app.app.inject({
      method: 'POST',
      url: '/api/federation/uplink/connect',
      payload: {
        hubUrl: hub.baseUrl,
        enrollmentToken: enr.json().data.enrollmentToken as string,
        machineLabel: label
      }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.uplink.connected).toBe(true);
    return {
      app: node.app,
      id: node.app.remoteAccess.getSettings().machineId,
      dir,
      baseUrl: node.baseUrl,
      port: node.port
    };
  }

  async function waitFleetOnline(
    hub: SideraApp,
    ids: readonly string[]
  ): Promise<Record<string, unknown>> {
    return waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d: { machines: Array<{ machineId: string; online: boolean; hasSnapshot: boolean }> }) =>
        ids.every((id) =>
          d.machines.some((m) => m.machineId === id && m.online && m.hasSnapshot)
        ),
      6_000,
      'fleet nodes online with snapshots'
    );
  }

  async function getPanorama(app: SideraApp): Promise<Record<string, any>> {
    const res = await app.app.inject({ method: 'GET', url: '/api/federation/panorama' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.json().data as Record<string, any>;
  }

  async function createSkillWithPackage(
    app: SideraApp,
    input: { name: string; slug: string; content: string }
  ): Promise<{ resourceId: string; revision: number; packageHash: string }> {
    const created = await app.modules.catalog.service.createResource({
      kind: 'skill',
      name: input.name,
      description: `Skill ${input.name}`,
      ownership: { kind: 'shared' },
      configuration: { skillSlug: input.slug }
    });
    const saved = await app.modules.catalog.service.saveResourcePackage(
      created.resourceId,
      created.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'sidera-skill-v1',
        files: [{ path: 'SKILL.md', encoding: 'utf8', content: input.content }]
      }
    );
    const hash =
      saved.package !== undefined && 'packageHash' in saved.package
        ? String(saved.package.packageHash)
        : '';
    return { resourceId: saved.resourceId, revision: saved.revision, packageHash: hash };
  }

  it('PATCH /api/federation/machines/:machineId validates, persists alias/label, and syncs Hub <-> Spoke without reconnect', async () => {
    const hubDir = temporaryDirectory('sidera-waveh1-hub-');
    const hubNode = await setupFleetNode(hubDir);
    const hub = hubNode.app;
    const hubId = hub.remoteAccess.getSettings().machineId;
    const spokeA = await connectSpoke(hubNode, 'SpokeA');
    await waitFleetOnline(hub, [spokeA.id]);

    const hubStatusBefore = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data;
    expect(hubStatusBefore.self.alias).toBeNull();
    expect(hubStatusBefore.machines.every((m: { alias?: unknown }) => 'alias' in m)).toBe(true);

    // Hub renames a connected Spoke -> Spoke receives identity_update and both sides stay consistent.
    const patchSpokeFromHub = await hub.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${spokeA.id}`,
      payload: { label: '杭州云节点', alias: '杭云' }
    });
    expect(patchSpokeFromHub.statusCode).toBe(200);
    expect(patchSpokeFromHub.json().data.machine).toMatchObject({
      machineId: spokeA.id,
      label: '杭州云节点',
      alias: '杭云',
      isSelf: false
    });
    const hubAfterRename = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data;
    expect(
      hubAfterRename.machines.find((m: { machineId: string }) => m.machineId === spokeA.id)
    ).toMatchObject({ label: '杭州云节点', alias: '杭云' });

    await waitFor(
      async () =>
        (await spokeA.app.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d: { self: { label: string; alias: string | null } }) =>
        d.self.label === '杭州云节点' && d.self.alias === '杭云',
      5_000,
      'Spoke receives identity_update from Hub'
    );

    // Spoke renames itself -> Hub updates its machines table without reconnect.
    const patchSelfFromSpoke = await spokeA.app.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${spokeA.id}`,
      payload: { label: '本地新名', alias: '新机' }
    });
    expect(patchSelfFromSpoke.statusCode).toBe(200);
    expect(patchSelfFromSpoke.json().data.machine).toMatchObject({
      machineId: spokeA.id,
      label: '本地新名',
      alias: '新机',
      isSelf: true
    });
    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d: { machines: Array<{ machineId: string; label: string; alias: string | null }> }) => {
        const found = d.machines.find((m) => m.machineId === spokeA.id);
        return found?.label === '本地新名' && found?.alias === '新机';
      },
      5_000,
      'Hub receives Spoke self identity_update'
    );

    // Alias clearing accepts both "" and null; label path handles trimming.
    const clearEmpty = await hub.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${spokeA.id}`,
      payload: { alias: '' }
    });
    expect(clearEmpty.statusCode).toBe(200);
    expect(clearEmpty.json().data.machine.alias).toBeNull();
    await waitFor(
      async () =>
        (await spokeA.app.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d: { self: { alias: string | null } }) => d.self.alias === null,
      5_000,
      'Spoke observes cleared alias'
    );
    const setAgain = await hub.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${spokeA.id}`,
      payload: { alias: ' 短名 ' }
    });
    expect(setAgain.statusCode).toBe(200);
    expect(setAgain.json().data.machine.alias).toBe('短名');
    const clearNull = await hub.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${spokeA.id}`,
      payload: { alias: null }
    });
    expect(clearNull.statusCode).toBe(200);
    expect(clearNull.json().data.machine.alias).toBeNull();

    // Hub self rename via PATCH, and Spoke-forwarded rename of the Hub from Spoke.
    const patchHubSelf = await hub.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${hubId}`,
      payload: { label: '枢纽主节点', alias: '枢纽' }
    });
    expect(patchHubSelf.statusCode).toBe(200);
    expect(patchHubSelf.json().data.machine).toMatchObject({
      machineId: hubId,
      label: '枢纽主节点',
      alias: '枢纽',
      isSelf: true
    });
    await waitFor(
      async () => getPanorama(spokeA.app),
      (p: { machines: Array<{ machineId: string; label: string; alias: string | null }> }) => {
        const hubEntry = p.machines.find((m) => m.machineId === hubId);
        return hubEntry?.label === '枢纽主节点' && hubEntry?.alias === '枢纽';
      },
      6_000,
      'Spoke panorama syncs Hub self rename'
    );

    const patchHubFromSpoke = await spokeA.app.app.inject({
      method: 'PATCH',
      url: `/api/federation/machines/${hubId}`,
      payload: { label: '杭州阿里云 VPS 枢纽', alias: '杭云' }
    });
    expect(patchHubFromSpoke.statusCode).toBe(200);
    expect(patchHubFromSpoke.json().data.machine).toMatchObject({
      machineId: hubId,
      label: '杭州阿里云 VPS 枢纽',
      alias: '杭云',
      isSelf: false
    });
    const hubStatusAfterSpokeEdit = (
      await hub.app.inject({ method: 'GET', url: '/api/federation/status' })
    ).json().data;
    expect(hubStatusAfterSpokeEdit.self).toMatchObject({
      label: '杭州阿里云 VPS 枢纽',
      alias: '杭云'
    });
    expect(
      hubStatusAfterSpokeEdit.machines.find((m: { machineId: string }) => m.machineId === hubId)
    ).toMatchObject({
      isSelf: true,
      label: '杭州阿里云 VPS 枢纽',
      alias: '杭云'
    });

    // Validation guards.
    for (const badPayload of [
      { nickname: 'x' },
      {},
      { label: '' },
      { label: '   ' },
      { label: 'x'.repeat(65) },
      { alias: 'y'.repeat(17) },
      { alias: 123 },
      { label: 42 }
    ]) {
      const res = await hub.app.inject({
        method: 'PATCH',
        url: `/api/federation/machines/${spokeA.id}`,
        payload: badPayload
      });
      expect(res.statusCode, `bad payload ${JSON.stringify(badPayload)}`).toBe(400);
      expect(res.json().error).toBe('invalid_request');
    }
    const unknownMachine = await hub.app.inject({
      method: 'PATCH',
      url: '/api/federation/machines/mch_does_not_exist',
      payload: { label: 'Nope' }
    });
    expect(unknownMachine.statusCode).toBe(404);
    expect(unknownMachine.json().error).toBe('machine_not_found');
  }, 25_000);

  it('provides 3-node bidirectional panorama and maxHops=1 reverse proxy with SSE, guards, hop limit, and offline sibling snapshot', async () => {
    const hubDir = temporaryDirectory('sidera-waveh2-hub-');
    const hubProjectDir = temporaryDirectory('sidera-waveh2-proj-');
    const hubNode = await setupFleetNode(hubDir, { projectRoots: [hubProjectDir] });
    const hub = hubNode.app;
    const hubId = hub.remoteAccess.getSettings().machineId;

    const spokeA = await connectSpoke(hubNode, 'SpokeA');
    const spokeB = await connectSpoke(hubNode, 'SpokeB');
    const ids = [hubId, spokeA.id, spokeB.id];
    await waitFleetOnline(hub, [spokeA.id, spokeB.id]);

    // Seed one role on Hub and one role on Spoke B.
    const hubRole = await hub.modules.catalog.service.createRole({
      name: 'Hub Role',
      description: 'Role living on Hub',
      instructions: 'Hub instructions'
    });
    const bRole = await spokeB.app.modules.catalog.service.createRole({
      name: 'Spoke B Role',
      description: 'Role living on Spoke B',
      instructions: 'Spoke B instructions'
    });
    await spokeA.app.federation.uplink.pushSnapshotNow();
    await spokeB.app.federation.uplink.pushSnapshotNow();

    const hubPanorama = await waitFor(
      async () => getPanorama(hub),
      (p: { machines: Array<{ machineId: string; isSelf: boolean }>; roleAssets: Array<{ name: string }> }) =>
        p.machines.length >= 3 &&
        p.roleAssets.some((a) => a.name === 'Hub Role') &&
        p.roleAssets.some((a) => a.name === 'Spoke B Role'),
      6_000,
      'Hub panorama sees three nodes and both roles'
    );
    expect(hubPanorama.selfMachineId).toBe(hubId);
    expect(hubPanorama.isFederated).toBe(true);
    expect(hubPanorama.machines.find((m: { machineId: string }) => m.machineId === hubId)).toMatchObject({
      isSelf: true,
      reachability: 'local',
      online: true
    });
    expect(hubPanorama.machines.find((m: { machineId: string }) => m.machineId === spokeA.id)).toMatchObject({
      isSelf: false,
      reachability: 'online',
      online: true
    });
    expect(hubPanorama.machines.find((m: { machineId: string }) => m.machineId === spokeB.id)).toMatchObject({
      isSelf: false,
      reachability: 'online',
      online: true
    });

    const spokeAPanorama = await waitFor(
      async () => getPanorama(spokeA.app),
      (p: { machines: Array<{ machineId: string }>; roleAssets: Array<{ name: string }> }) =>
        ids.every((id) => p.machines.some((m) => m.machineId === id)) &&
        p.roleAssets.some((a) => a.name === 'Spoke B Role'),
      6_000,
      'Spoke A panorama sees full fleet'
    );
    expect(spokeAPanorama.selfMachineId).toBe(spokeA.id);
    expect(spokeAPanorama.isFederated).toBe(true);
    expect(spokeAPanorama.machines.find((m: { machineId: string }) => m.machineId === spokeA.id)).toMatchObject({
      isSelf: true,
      reachability: 'local'
    });
    expect(spokeAPanorama.machines.find((m: { machineId: string }) => m.machineId === hubId)).toMatchObject({
      isSelf: false,
      reachability: 'online'
    });

    // Spoke A -> Hub(self) read/write via single-hop reverse proxy.
    const rolesViaAtoHub = await spokeA.app.app.inject({
      method: 'GET',
      url: `/api/m/${hubId}/roles`
    });
    expect(rolesViaAtoHub.statusCode).toBe(200);
    expect(
      rolesViaAtoHub.json().data.some((r: { roleId: string }) => r.roleId === hubRole.roleId)
    ).toBe(true);

    const createRoleViaAtoHub = await spokeA.app.app.inject({
      method: 'POST',
      url: `/api/m/${hubId}/roles`,
      payload: { name: 'Proxied Hub Role', description: 'Created via Spoke A', instructions: 'Hello' }
    });
    expect(createRoleViaAtoHub.statusCode).toBe(201);
    const hubRoles = await hub.modules.catalog.service.listRoles({ includeArchived: false });
    expect(hubRoles.some((r) => r.name === 'Proxied Hub Role')).toBe(true);

    const createChatViaAtoHub = await spokeA.app.app.inject({
      method: 'POST',
      url: `/api/m/${hubId}/chats`,
      payload: {
        roleId: hubRole.roleId,
        directory: hubProjectDir,
        title: 'Chat created from Spoke A'
      }
    });
    expect(createChatViaAtoHub.statusCode).toBe(201);
    const hubChatId = createChatViaAtoHub.json().data.chatId as string;
    const hubChats = await hub.modules.chat.service.list({ includeArchived: false });
    expect(hubChats.some((c) => c.chatId === hubChatId && c.title === 'Chat created from Spoke A')).toBe(true);

    // Spoke A -> Spoke B online read/write through Hub single-hop bridge.
    const rolesViaAtoB = await spokeA.app.app.inject({
      method: 'GET',
      url: `/api/m/${spokeB.id}/roles`
    });
    expect(rolesViaAtoB.statusCode).toBe(200);
    expect(
      rolesViaAtoB.json().data.some((r: { roleId: string }) => r.roleId === bRole.roleId)
    ).toBe(true);

    const createRoleViaAtoB = await spokeA.app.app.inject({
      method: 'POST',
      url: `/api/m/${spokeB.id}/roles`,
      payload: { name: 'Proxied B Role', description: 'Created via Spoke A', instructions: 'B hello' }
    });
    expect(createRoleViaAtoB.statusCode).toBe(201);
    const bRolesAfterProxy = await spokeB.app.modules.catalog.service.listRoles({
      includeArchived: false
    });
    expect(bRolesAfterProxy.some((r) => r.name === 'Proxied B Role')).toBe(true);

    // Host-GUI, non-whitelisted CLI, and /api/remote/* are blocked across single-hop proxy.
    for (const targetId of [hubId, spokeB.id]) {
      const pickPath = await spokeA.app.app.inject({
        method: 'POST',
        url: `/api/m/${targetId}/system/pick-path`,
        payload: { mode: 'directory' }
      });
      expect(pickPath.statusCode, `pick-path blocked for ${targetId}`).toBe(403);
      expect(pickPath.json().error).toBe('host_gui_action_local_only');

      const blockedCli = await spokeA.app.app.inject({
        method: 'GET',
        url: `/api/m/${targetId}/cli/worktrees`
      });
      expect(blockedCli.statusCode, `non-whitelisted cli blocked for ${targetId}`).toBe(403);

      const blockedRemote = await spokeA.app.app.inject({
        method: 'GET',
        url: `/api/m/${targetId}/remote/status`
      });
      expect(blockedRemote.statusCode, `/api/remote blocked for ${targetId}`).toBe(403);
      expect(blockedRemote.json().error).toBe('federation_proxy_forbidden');
    }

    // SSE passthrough Spoke A -> Hub -> Spoke B.
    const sseViaAtoB = await openSseOnUrl(
      `${spokeA.baseUrl}/api/m/${spokeB.id}/ui-events`
    );
    expect(sseViaAtoB.statusCode).toBe(200);
    await sseViaAtoB.waitForText(': connected');
    const createdOnB = await spokeB.app.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { roleId: bRole.roleId, directory: spokeB.dir, title: 'SSE Trigger Chat' }
    });
    expect(createdOnB.statusCode).toBe(201);
    const sseText = await sseViaAtoB.waitForText('chats.changed');
    expect(sseText).toContain('chats.changed');
    sseViaAtoB.close();

    // hopCount anti-loop: craft raw tunnel connection and send invalid hop frames.
    const enrProbe = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'RawProbe' }
    });
    const probeClaim = await fetch(`${hubNode.baseUrl}/api/federation/enrollments/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: enrProbe.json().data.enrollmentToken,
        machineId: 'mch_rawprobe',
        label: 'RawProbe',
        hostname: 'rawprobe.local',
        platform: 'darwin',
        endpoints: []
      })
    });
    expect(probeClaim.status).toBe(200);
    const probeToken = (await probeClaim.json()).data.machineToken as string;
    const rawSocket = net.connect(hubNode.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      rawSocket.once('connect', () => resolve());
      rawSocket.once('error', reject);
    });
    const rawFrames = new Map<
      string,
      {
        statusCode: number;
        chunks: Buffer[];
        resolve: (value: { statusCode: number; body: string }) => void;
        reject: (err: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let upgradeBuffer = Buffer.alloc(0);
    let upgradeDone = false;
    const decoder = new FederationFrameDecoder(
      (frame, payload) => {
        if (frame.type === 'http_res_head') {
          const entry = rawFrames.get(frame.streamId);
          if (entry) entry.statusCode = frame.statusCode;
        } else if (frame.type === 'http_res_chunk') {
          const entry = rawFrames.get(frame.streamId);
          if (entry && payload) entry.chunks.push(payload);
        } else if (frame.type === 'http_res_end') {
          const entry = rawFrames.get(frame.streamId);
          if (entry) {
            rawFrames.delete(frame.streamId);
            clearTimeout(entry.timer);
            entry.resolve({
              statusCode: entry.statusCode,
              body: Buffer.concat(entry.chunks).toString('utf8')
            });
          }
        }
      },
      () => undefined
    );
    const rawUpgradeComplete = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('raw tunnel upgrade timeout')), 3_000);
      const onData = (chunk: Buffer): void => {
        upgradeBuffer = Buffer.concat([upgradeBuffer, chunk]);
        if (!upgradeDone) {
          const idx = upgradeBuffer.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const headText = upgradeBuffer.subarray(0, idx).toString('utf8');
          if (!headText.includes(' 101 ')) {
            clearTimeout(timer);
            reject(new Error(`upgrade failed: ${headText}`));
            return;
          }
          upgradeDone = true;
          clearTimeout(timer);
          rawSocket.off('data', onData);
          const rest = upgradeBuffer.subarray(idx + 4);
          if (rest.byteLength > 0) decoder.push(rest);
          rawSocket.on('data', (c: Buffer) => decoder.push(c));
          resolve();
        }
      };
      rawSocket.on('data', onData);
    });
    rawSocket.write(
      `GET /api/federation/tunnel HTTP/1.1\r\nHost: 127.0.0.1:${hubNode.port}\r\nConnection: Upgrade\r\nUpgrade: sidera-federation/1\r\nAuthorization: Bearer ${probeToken}\r\n\r\n`
    );
    await rawUpgradeComplete;
    const waitRawResponse = (
      streamId: string,
      frame: FederationFrame
    ): Promise<{ statusCode: number; body: string }> => {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          rawFrames.delete(streamId);
          reject(new Error(`raw tunnel response timeout for ${streamId}`));
        }, 4_000);
        rawFrames.set(streamId, { statusCode: 0, chunks: [], resolve, reject, timer });
        rawSocket.write(encodeFederationFrame(frame));
      });
    };
    const hopTwo = await waitRawResponse('raw-hop2', {
      type: 'http_req',
      streamId: 'raw-hop2',
      method: 'GET',
      path: '/api/chats',
      headers: {},
      authMode: 'paired_device',
      end: true,
      hopCount: 2,
      targetMachineId: hubId
    });
    expect(hopTwo.statusCode).toBe(400);
    expect(JSON.parse(hopTwo.body).error).toBe('federation_hop_limit_exceeded');

    const nestedProxy = await waitRawResponse('raw-nested', {
      type: 'http_req',
      streamId: 'raw-nested',
      method: 'GET',
      path: `/api/m/${hubId}/chats`,
      headers: {},
      authMode: 'paired_device',
      end: true,
      hopCount: 1,
      targetMachineId: hubId
    });
    expect(nestedProxy.statusCode).toBe(400);
    expect(JSON.parse(nestedProxy.body).error).toBe('federation_hop_limit_exceeded');
    rawSocket.destroy();

    // Spoke B goes offline; Spoke A reads Spoke B's offline snapshot via Hub.
    await spokeB.app.federation.uplink.pushSnapshotNow();
    await waitFor(
      async () => getPanorama(hub),
      (p: { roleAssets: Array<{ name: string }> }) =>
        p.roleAssets.some((a) => a.name === 'Proxied B Role'),
      6_000,
      'Hub snapshot for Spoke B includes proxied role'
    );
    await spokeB.app.close();
    openApps.splice(openApps.indexOf(spokeB.app), 1);

    await waitFor(
      async () => getPanorama(spokeA.app),
      (p: {
        machines: Array<{ machineId: string; online: boolean; reachability: string }>;
      }) => {
        const b = p.machines.find((m) => m.machineId === spokeB.id);
        return b?.online === false && b?.reachability === 'offline_snapshot';
      },
      6_000,
      'Spoke A panorama marks offline sibling as offline_snapshot'
    );

    const offlineRolesViaA = await spokeA.app.app.inject({
      method: 'GET',
      url: `/api/m/${spokeB.id}/roles`
    });
    expect(offlineRolesViaA.statusCode).toBe(200);
    expect(offlineRolesViaA.headers['x-sidera-machine-offline']).toBe('snapshot');
    expect(typeof offlineRolesViaA.headers['x-sidera-snapshot-at']).toBe('string');
    expect(
      offlineRolesViaA.json().data.some((r: { name: string }) => r.name === 'Proxied B Role')
    ).toBe(true);

    const offlineWriteViaA = await spokeA.app.app.inject({
      method: 'POST',
      url: `/api/m/${spokeB.id}/roles`,
      payload: { name: 'Should Fail', description: 'x', instructions: 'y' }
    });
    expect(offlineWriteViaA.statusCode).toBe(503);
    expect(offlineWriteViaA.json().error).toBe('machine_offline_readonly');

    const offlineRolesViaHub = await hub.app.inject({
      method: 'GET',
      url: `/api/m/${spokeB.id}/roles`
    });
    expect(offlineRolesViaHub.statusCode).toBe(200);
    expect(offlineRolesViaHub.headers['x-sidera-machine-offline']).toBe('snapshot');
  }, 35_000);

  it('GET /api/federation/panorama aggregates role/skill fingerprints, dedupes machines, marks unknowns/ephemerals, and leaks zero secrets', async () => {
    const hubDir = temporaryDirectory('sidera-waveh3-hub-');
    const hubProjectDir = temporaryDirectory('sidera-waveh3-proj-');
    const hubNode = await setupFleetNode(hubDir, { projectRoots: [hubProjectDir] });
    const hub = hubNode.app;
    const hubId = hub.remoteAccess.getSettings().machineId;
    const spokeA = await connectSpoke(hubNode, 'SpokeA');
    await waitFleetOnline(hub, [spokeA.id]);

    // Claim-only machine never connects and never uploads a snapshot.
    const enrGhost = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'Ghost' }
    });
    const ghostClaim = await fetch(`${hubNode.baseUrl}/api/federation/enrollments/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: enrGhost.json().data.enrollmentToken,
        machineId: 'mch_ghost_unknown',
        label: 'Ghost',
        hostname: 'ghost.local',
        platform: 'linux',
        endpoints: []
      })
    });
    expect(ghostClaim.status).toBe(200);

    // Identical role + skill on both machines, one has runtimeConfigId difference intentionally ignored.
    const sharedSkillHub = await createSkillWithPackage(hub, {
      name: 'shared-skill',
      slug: 'shared-skill',
      content: '---\nname: shared-skill\ndescription: Shared\n---\nSECRET_SKILL_FILE_BODY\n'
    });
    const sharedSkillA = await createSkillWithPackage(spokeA.app, {
      name: 'shared-skill',
      slug: 'shared-skill',
      content: '---\nname: shared-skill\ndescription: Shared\n---\nSECRET_SKILL_FILE_BODY\n'
    });
    expect(sharedSkillHub.packageHash).toBe(sharedSkillA.packageHash);
    expect(sharedSkillHub.packageHash).not.toBe('');

    const hubRuntime = await hub.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: createFakeCliBinary(hubDir)
    });
    const hubConfig = await hub.modules.catalog.service.createRuntimeConfig({
      name: 'Hub Codex',
      runtimeId: hubRuntime.runtimeId
    });
    const sharedRoleHub = await hub.modules.catalog.service.createRole({
      name: 'Shared Coder',
      description: 'Portable shared coder',
      instructions: 'SECRET_ROLE_INSTRUCTIONS_SHARED',
      avatar: 'pixel:coder',
      permissionMode: 'full-access',
      runtimeConfigId: hubConfig.runtimeConfigId,
      resources: [
        { resourceId: sharedSkillHub.resourceId, revision: sharedSkillHub.revision }
      ]
    });
    const sharedRoleA = await spokeA.app.modules.catalog.service.createRole({
      name: 'Shared Coder',
      description: 'Portable shared coder',
      instructions: 'SECRET_ROLE_INSTRUCTIONS_SHARED',
      avatar: 'pixel:coder',
      permissionMode: 'full-access',
      resources: [
        { resourceId: sharedSkillA.resourceId, revision: sharedSkillA.revision }
      ]
    });
    expect(sharedRoleHub.name).toBe('Shared Coder');
    expect(sharedRoleA.name).toBe('Shared Coder');

    // Same name but changed instructions -> variant diff.
    const variantHub = await hub.modules.catalog.service.createRole({
      name: 'Variant Agent',
      description: 'Variant test',
      instructions: 'SECRET_ROLE_INSTRUCTIONS_VARIANT_HUB'
    });
    await spokeA.app.modules.catalog.service.createRole({
      name: 'Variant Agent',
      description: 'Variant test',
      instructions: 'SECRET_ROLE_INSTRUCTIONS_VARIANT_SPOKE'
    });
    expect(variantHub.roleId).toBeTruthy();

    // Duplicate same normalized name on same machine -> 2 instances, K=1.
    await spokeA.app.modules.catalog.service.createRole({
      name: 'Dup Agent',
      description: 'Dup one',
      instructions: 'dup one'
    });
    await spokeA.app.modules.catalog.service.createRole({
      name: '  DUP   AGENT ',
      description: 'Dup two',
      instructions: 'dup two'
    });

    // Variant skill with different package hash.
    await createSkillWithPackage(hub, {
      name: 'diff-skill',
      slug: 'diff-skill',
      content: '---\nname: diff-skill\ndescription: Diff\n---\nSECRET_DIFF_SKILL_BODY_HUB\n'
    });
    await createSkillWithPackage(spokeA.app, {
      name: 'diff-skill',
      slug: 'diff-skill',
      content: '---\nname: diff-skill\ndescription: Diff\n---\nSECRET_DIFF_SKILL_BODY_SPOKE\n'
    });

    // Pure host-path skill (no portable package) is reported distributable: false.
    await hub.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'host-only-skill',
      description: 'Host path only',
      ownership: { kind: 'shared' },
      configuration: { skillSlug: 'host-only-skill', hostPath: '/opt/host/secret-path' }
    });

    // Ephemeral demand-scoped role on Hub.
    const demandRes = await hub.app.inject({
      method: 'POST',
      url: '/api/task-space/demands',
      payload: { project: hubProjectDir, title: 'Ephemeral demand' }
    });
    expect(demandRes.statusCode).toBe(201);
    const demandId = demandRes.json().data.demandId as string;
    const ephemeralCreate = await hub.app.inject({
      method: 'POST',
      url: '/api/cli/studio/roles',
      headers: {
        host: '127.0.0.1:4519',
        'content-type': 'application/json',
        'x-sidera-cli-token': hub.cliAuth.localCliToken
      },
      payload: {
        name: 'Temp Filler',
        description: 'Temporary seat filler',
        instructions: 'SECRET_EPHEMERAL_INSTRUCTION',
        ephemeralDemandId: demandId
      }
    });
    expect(ephemeralCreate.statusCode).toBe(201);

    // Chat with secret message content that must never enter panorama.
    const chatRes = await hub.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        roleId: sharedRoleHub.roleId,
        directory: hubProjectDir,
        title: 'Panorama privacy chat'
      }
    });
    expect(chatRes.statusCode).toBe(201);
    const chatId = chatRes.json().data.chatId as string;
    const inputRes = await hub.app.inject({
      method: 'POST',
      url: `/api/chats/${chatId}/inputs`,
      payload: {
        inputId: randomUUID(),
        kind: 'message',
        text: 'TOP_SECRET_CHAT_MESSAGE_BODY'
      }
    });
    expect(inputRes.statusCode).toBe(202);

    await spokeA.app.federation.uplink.pushSnapshotNow();
    const panorama = await waitFor(
      async () => getPanorama(hub),
      (p: { machines: Array<{ machineId: string }>; roleAssets: Array<{ name: string; instances: unknown[] }> }) =>
        p.machines.some((m) => m.machineId === 'mch_ghost_unknown') &&
        p.roleAssets.some((a) => a.name === 'Shared Coder' && a.instances.length === 2),
      6_000,
      'Hub panorama aggregates Hub and Spoke A assets'
    );

    expect(panorama.selfMachineId).toBe(hubId);
    expect(panorama.isFederated).toBe(true);
    expect(panorama.machines).toHaveLength(3);
    const ghost = panorama.machines.find(
      (m: { machineId: string }) => m.machineId === 'mch_ghost_unknown'
    );
    expect(ghost).toMatchObject({
      online: false,
      reachability: 'unreachable_unknown',
      isSelf: false,
      snapshotUpdatedAt: null
    });

    const sharedRoleAsset = panorama.roleAssets.find(
      (a: { name: string }) => a.name === 'Shared Coder'
    ) as Record<string, any>;
    expect(sharedRoleAsset).toMatchObject({
      installedCount: 2,
      applicableCount: 3,
      hasVariantDiff: false
    });
    expect(sharedRoleAsset.unknownMachineIds).toContain('mch_ghost_unknown');
    expect(sharedRoleAsset.instances).toHaveLength(2);
    const sharedFingerprints = sharedRoleAsset.instances.map(
      (i: { definitionFingerprint: string }) => i.definitionFingerprint
    );
    expect(sharedFingerprints[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(sharedFingerprints[0]).toBe(sharedFingerprints[1]);

    const variantAsset = panorama.roleAssets.find(
      (a: { name: string }) => a.name === 'Variant Agent'
    ) as Record<string, any>;
    expect(variantAsset).toMatchObject({
      installedCount: 2,
      applicableCount: 3,
      hasVariantDiff: true
    });
    expect(
      new Set(
        variantAsset.instances.map(
          (i: { definitionFingerprint: string }) => i.definitionFingerprint
        )
      ).size
    ).toBe(2);

    const dupAsset = panorama.roleAssets.find(
      (a: { assetKey: string }) => a.assetKey === 'dup agent'
    ) as Record<string, any>;
    expect(dupAsset.instances).toHaveLength(2);
    expect(dupAsset.installedCount).toBe(1);
    expect(dupAsset.instances.every((i: { machineId: string }) => i.machineId === spokeA.id)).toBe(true);

    const ephemeralAsset = panorama.roleAssets.find(
      (a: { name: string }) => a.name === 'Temp Filler'
    ) as Record<string, any>;
    expect(ephemeralAsset).toMatchObject({
      ephemeral: true,
      installedCount: 1,
      applicableCount: 3
    });
    expect(ephemeralAsset.unknownMachineIds).toContain('mch_ghost_unknown');

    const sharedSkillAsset = panorama.skillAssets.find(
      (a: { skillSlug: string }) => a.skillSlug === 'shared-skill'
    ) as Record<string, any>;
    expect(sharedSkillAsset).toMatchObject({
      installedCount: 2,
      applicableCount: 3,
      hasVariantDiff: false
    });
    expect(sharedSkillAsset.unknownMachineIds).toContain('mch_ghost_unknown');
    expect(
      sharedSkillAsset.instances.every(
        (i: { packageHash: string | null; distributable: boolean }) =>
          typeof i.packageHash === 'string' && i.distributable === true
      )
    ).toBe(true);

    const diffSkillAsset = panorama.skillAssets.find(
      (a: { skillSlug: string }) => a.skillSlug === 'diff-skill'
    ) as Record<string, any>;
    expect(diffSkillAsset.hasVariantDiff).toBe(true);

    const hostOnlyAsset = panorama.skillAssets.find(
      (a: { skillSlug: string }) => a.skillSlug === 'host-only-skill'
    ) as Record<string, any>;
    expect(hostOnlyAsset.instances).toHaveLength(1);
    expect(hostOnlyAsset.instances[0]).toMatchObject({
      packageHash: null,
      distributable: false
    });

    const serialized = JSON.stringify(panorama);
    for (const secret of [
      'SECRET_ROLE_INSTRUCTIONS_SHARED',
      'SECRET_ROLE_INSTRUCTIONS_VARIANT_HUB',
      'SECRET_ROLE_INSTRUCTIONS_VARIANT_SPOKE',
      'SECRET_EPHEMERAL_INSTRUCTION',
      'SECRET_SKILL_FILE_BODY',
      'SECRET_DIFF_SKILL_BODY_HUB',
      'SECRET_DIFF_SKILL_BODY_SPOKE',
      'TOP_SECRET_CHAT_MESSAGE_BODY',
      '/opt/host/secret-path'
    ]) {
      expect(serialized.includes(secret), `panorama leaked ${secret}`).toBe(false);
    }
    expect(serialized.includes('"instructions"')).toBe(false);
    expect(serialized.includes('recordsByChatId')).toBe(false);

    // Spoke A panorama is also fully reconstructed from Hub panorama_sync.
    const spokePanorama = await waitFor(
      async () => getPanorama(spokeA.app),
      (p: { roleAssets: Array<{ name: string; instances: unknown[] }> }) =>
        p.roleAssets.some((a) => a.name === 'Shared Coder' && a.instances.length === 2),
      6_000,
      'Spoke A panorama mirrors aggregated assets'
    );
    expect(spokePanorama.machines).toHaveLength(3);
    const spokeSharedRole = spokePanorama.roleAssets.find(
      (a: { name: string }) => a.name === 'Shared Coder'
    ) as Record<string, any>;
    expect(spokeSharedRole.installedCount).toBe(2);
    expect(spokeSharedRole.applicableCount).toBe(3);
    expect(spokeSharedRole.unknownMachineIds).toContain('mch_ghost_unknown');
    expect(spokeSharedRole.hasVariantDiff).toBe(false);
  }, 30_000);

  it('POST /api/federation/catalog/distribute performs create_only preflight, protects conflicts, supports overwrite_confirmed with bound-skill warnings, and rejects stale fingerprints', async () => {
    const hubDir = temporaryDirectory('sidera-waveh4-hub-');
    const hubNode = await setupFleetNode(hubDir);
    const hub = hubNode.app;
    const hubId = hub.remoteAccess.getSettings().machineId;
    const spokeMissing = await connectSpoke(hubNode, 'SpokeMissing');
    const spokeSame = await connectSpoke(hubNode, 'SpokeSame');
    const spokeDiff = await connectSpoke(hubNode, 'SpokeDiff');
    await waitFleetOnline(hub, [spokeMissing.id, spokeSame.id, spokeDiff.id]);

    // Offline registered target (claimed but never connected).
    const enrOffline = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/enrollments',
      payload: { labelHint: 'OfflineTarget' }
    });
    const offlineClaim = await fetch(`${hubNode.baseUrl}/api/federation/enrollments/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enrollmentToken: enrOffline.json().data.enrollmentToken,
        machineId: 'mch_offline_target',
        label: 'OfflineTarget',
        hostname: 'offline.local',
        platform: 'linux',
        endpoints: []
      })
    });
    expect(offlineClaim.status).toBe(200);

    // Source assets on Hub: one role bound to two skills.
    const skillOneHub = await createSkillWithPackage(hub, {
      name: 'deploy-helper',
      slug: 'deploy-helper',
      content:
        '---\nname: deploy-helper\ndescription: Deploy helper\n---\n# Deploy v2\nUse the new rollout flow.\n'
    });
    const skillTwoHub = await createSkillWithPackage(hub, {
      name: 'lint-helper',
      slug: 'lint-helper',
      content: '---\nname: lint-helper\ndescription: Lint helper\n---\n# Lint v1\nRun lint.\n'
    });
    const sourceRole = await hub.modules.catalog.service.createRole({
      name: 'Release Captain',
      description: 'Coordinates releases',
      instructions: 'Release carefully with verified gates.',
      avatar: 'pixel:manager',
      resources: [
        { resourceId: skillOneHub.resourceId, revision: skillOneHub.revision },
        { resourceId: skillTwoHub.resourceId, revision: skillTwoHub.revision }
      ]
    });

    // SpokeSame has byte-identical role + skills.
    await createSkillWithPackage(spokeSame.app, {
      name: 'deploy-helper',
      slug: 'deploy-helper',
      content:
        '---\nname: deploy-helper\ndescription: Deploy helper\n---\n# Deploy v2\nUse the new rollout flow.\n'
    });
    const sameSkillTwo = await createSkillWithPackage(spokeSame.app, {
      name: 'lint-helper',
      slug: 'lint-helper',
      content: '---\nname: lint-helper\ndescription: Lint helper\n---\n# Lint v1\nRun lint.\n'
    });
    const sameResources = await spokeSame.app.modules.catalog.service.listResources({
      includeArchived: false
    });
    const sameSkillOne = sameResources.find((r) => r.name === 'deploy-helper')!;
    const sameRole = await spokeSame.app.modules.catalog.service.createRole({
      name: 'Release Captain',
      description: 'Coordinates releases',
      instructions: 'Release carefully with verified gates.',
      avatar: 'pixel:manager',
      resources: [
        { resourceId: sameSkillOne.resourceId, revision: sameSkillOne.revision },
        { resourceId: sameSkillTwo.resourceId, revision: sameSkillTwo.revision }
      ]
    });

    // SpokeDiff has same role name with different instructions, a divergent bound skill,
    // and is missing the second bound skill entirely.
    await createSkillWithPackage(spokeDiff.app, {
      name: 'deploy-helper',
      slug: 'deploy-helper',
      content:
        '---\nname: deploy-helper\ndescription: Deploy helper\n---\n# Deploy v1\nLegacy local rollout only.\n'
    });
    const diffResourcesBefore = await spokeDiff.app.modules.catalog.service.listResources({
      includeArchived: false
    });
    const diffSkillOne = diffResourcesBefore.find((r) => r.name === 'deploy-helper')!;
    const diffRole = await spokeDiff.app.modules.catalog.service.createRole({
      name: 'Release Captain',
      description: 'Coordinates releases',
      instructions: 'Old local release instructions that must survive create_only.',
      avatar: 'pixel:manager',
      resources: [{ resourceId: diffSkillOne.resourceId, revision: diffSkillOne.revision }]
    });

    const body = {
      fromMachineId: hubId,
      toMachineIds: [spokeMissing.id, spokeSame.id, spokeDiff.id, 'mch_offline_target'],
      kind: 'role',
      sourceId: sourceRole.roleId,
      mode: 'create_only'
    };
    const distributeRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: body
    });
    expect(distributeRes.statusCode).toBe(200);
    const distributeData = distributeRes.json().data;
    expect(distributeData.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const results = distributeData.results as Array<Record<string, any>>;
    expect(results).toHaveLength(4);
    const byMachine = new Map(results.map((r) => [r.machineId as string, r]));
    expect(byMachine.get(spokeMissing.id)).toMatchObject({ status: 'installed' });
    expect(typeof byMachine.get(spokeMissing.id)!.targetObjectId).toBe('string');
    expect(byMachine.get(spokeSame.id)).toMatchObject({
      status: 'already_identical',
      targetObjectId: sameRole.roleId
    });
    expect(byMachine.get(spokeDiff.id)).toMatchObject({
      status: 'conflict_exists',
      existingObjectId: diffRole.roleId
    });
    expect(byMachine.get(spokeDiff.id)!.existingFingerprint).not.toBe(
      distributeData.sourceFingerprint
    );
    expect(byMachine.get('mch_offline_target')).toMatchObject({ status: 'skipped_offline' });

    // Missing target received role + both bound skills.
    const missingRoles = await spokeMissing.app.modules.catalog.service.listRoles({
      includeArchived: false
    });
    const installedMissingRole = missingRoles.find((r) => r.name === 'Release Captain');
    expect(installedMissingRole).toBeDefined();
    expect(installedMissingRole!.instructions).toBe('Release carefully with verified gates.');
    expect(installedMissingRole!.resources).toHaveLength(2);
    const missingResources = await spokeMissing.app.modules.catalog.service.listResources({
      includeArchived: false
    });
    expect(missingResources.some((r) => r.name === 'deploy-helper')).toBe(true);
    expect(missingResources.some((r) => r.name === 'lint-helper')).toBe(true);

    // Conflict target is completely untouched in create_only mode.
    const diffRoleAfterConflict = await spokeDiff.app.modules.catalog.service.getRole({
      roleId: diffRole.roleId
    });
    expect(diffRoleAfterConflict.instructions).toBe(
      'Old local release instructions that must survive create_only.'
    );
    const diffResourcesAfterConflict = await spokeDiff.app.modules.catalog.service.listResources({
      includeArchived: false
    });
    expect(diffResourcesAfterConflict.some((r) => r.name === 'lint-helper')).toBe(false);
    const diffSkillAfterConflict = await spokeDiff.app.modules.catalog.service.readResourcePackage(
      { resourceId: diffSkillOne.resourceId, revision: diffSkillOne.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect(
      'files' in diffSkillAfterConflict &&
        diffSkillAfterConflict.files[0]!.content.includes('Legacy local rollout only.')
    ).toBe(true);

    // Stale expectedFingerprint -> 409 source_fingerprint_changed.
    const staleRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        ...body,
        toMachineIds: [spokeMissing.id],
        expectedFingerprint: '0'.repeat(64)
      }
    });
    expect(staleRes.statusCode).toBe(409);
    expect(staleRes.json().error).toBe('source_fingerprint_changed');

    // Explicit overwrite_confirmed updates divergent role, keeps divergent bound skill
    // with warning, and installs the missing bound skill.
    const overwriteRes = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        ...body,
        toMachineIds: [spokeDiff.id],
        expectedFingerprint: distributeData.sourceFingerprint,
        mode: 'overwrite_confirmed',
        includeBoundSkills: true
      }
    });
    expect(overwriteRes.statusCode).toBe(200);
    const overwriteResult = overwriteRes.json().data.results[0] as Record<string, any>;
    expect(overwriteResult).toMatchObject({
      machineId: spokeDiff.id,
      status: 'updated',
      targetObjectId: diffRole.roleId
    });
    expect(Array.isArray(overwriteResult.warnings)).toBe(true);
    expect(
      (overwriteResult.warnings as string[]).some((warning) =>
        warning.includes('deploy-helper')
      )
    ).toBe(true);

    const diffRoleAfterOverwrite = await spokeDiff.app.modules.catalog.service.getRole({
      roleId: diffRole.roleId
    });
    expect(diffRoleAfterOverwrite.instructions).toBe(
      'Release carefully with verified gates.'
    );
    expect(diffRoleAfterOverwrite.resources).toHaveLength(2);
    const diffResourcesAfterOverwrite = await spokeDiff.app.modules.catalog.service.listResources({
      includeArchived: false
    });
    expect(diffResourcesAfterOverwrite.some((r) => r.name === 'lint-helper')).toBe(true);
    const diffDeployAfter = diffResourcesAfterOverwrite.find((r) => r.name === 'deploy-helper')!;
    const diffDeployPackage = await spokeDiff.app.modules.catalog.service.readResourcePackage(
      { resourceId: diffDeployAfter.resourceId, revision: diffDeployAfter.revision },
      { actor: 'local-owner', action: 'manage' }
    );
    expect(
      'files' in diffDeployPackage &&
        diffDeployPackage.files[0]!.content.includes('Legacy local rollout only.')
    ).toBe(true);

    // Spoke-initiated distribution via its local endpoint forwards through Hub.
    const spokeInitiated = await spokeMissing.app.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        fromMachineId: hubId,
        toMachineIds: [spokeMissing.id],
        kind: 'role',
        sourceId: sourceRole.roleId,
        mode: 'create_only'
      }
    });
    expect(spokeInitiated.statusCode).toBe(200);
    expect(spokeInitiated.json().data.results[0]).toMatchObject({
      machineId: spokeMissing.id,
      status: 'already_identical'
    });

    // Skill distribution: host-path-only skill is rejected 409 skill_not_distributable.
    const hostOnlySkill = await hub.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'host-path-skill',
      description: 'Host path only',
      ownership: { kind: 'shared' },
      configuration: { skillSlug: 'host-path-skill', hostPath: '/tmp/host-path' }
    });
    const hostOnlyDistribute = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        fromMachineId: hubId,
        toMachineIds: [spokeMissing.id],
        kind: 'skill',
        sourceId: hostOnlySkill.resourceId,
        mode: 'create_only'
      }
    });
    expect(hostOnlyDistribute.statusCode).toBe(409);
    expect(hostOnlyDistribute.json().error).toBe('skill_not_distributable');

    // Missing asset -> 404 asset_not_found; source offline -> 503 machine_offline.
    const missingAsset = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        fromMachineId: hubId,
        toMachineIds: [spokeMissing.id],
        kind: 'role',
        sourceId: '00000000-0000-4000-8000-000000000000',
        mode: 'create_only'
      }
    });
    expect(missingAsset.statusCode).toBe(404);
    expect(missingAsset.json().error).toBe('asset_not_found');

    await spokeMissing.app.close();
    openApps.splice(openApps.indexOf(spokeMissing.app), 1);
    await waitFor(
      async () => (await hub.app.inject({ method: 'GET', url: '/api/federation/status' })).json().data,
      (d: { machines: Array<{ machineId: string; online: boolean }> }) =>
        d.machines.find((m) => m.machineId === spokeMissing.id)?.online === false,
      5_000,
      'SpokeMissing offline'
    );
    const offlineSource = await hub.app.inject({
      method: 'POST',
      url: '/api/federation/catalog/distribute',
      payload: {
        fromMachineId: spokeMissing.id,
        toMachineIds: [hubId],
        kind: 'role',
        sourceId: sourceRole.roleId,
        mode: 'create_only'
      }
    });
    expect(offlineSource.statusCode).toBe(503);
    expect(offlineSource.json().error).toBe('machine_offline');

    // Request validation: unknown fields / duplicates / self target / invalid mode.
    for (const invalidBody of [
      { ...body, extra: true },
      { ...body, toMachineIds: [] },
      { ...body, toMachineIds: [hubId] },
      { ...body, toMachineIds: [spokeSame.id, spokeSame.id] },
      { ...body, mode: 'always_overwrite' },
      { ...body, kind: 'mcp' },
      { ...body, includeBoundSkills: 'yes' }
    ]) {
      const res = await hub.app.inject({
        method: 'POST',
        url: '/api/federation/catalog/distribute',
        payload: invalidBody
      });
      expect(res.statusCode, `invalid distribute ${JSON.stringify(invalidBody)}`).toBe(400);
      expect(res.json().error).toBe('invalid_request');
    }
  }, 35_000);
});

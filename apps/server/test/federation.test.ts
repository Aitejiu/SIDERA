import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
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
    const projectDirA = path.join(dirA, 'repo-a');
    mkdirSync(projectDirA, { recursive: true, mode: 0o700 });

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
          (m: { isSelf: boolean; online: boolean }) => !m.isSelf && m.online === true
        ),
      5_000,
      'Worker auto-enrolled via launchSidera'
    );
    expect(worker.federation.getStatus().uplink.connected).toBe(true);
    expect(existsSync(path.join(workerDir, 'federation-uplink.json'))).toBe(true);
  }, 15_000);
});

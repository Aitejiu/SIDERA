import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFakeRuntime,
  type AgentSession,
  type AgentWorkspace
} from '@sidera/agent';
import { createFakeActorHost } from '@sidera/orchestration';
import { createSideraServer, type SideraServerInstance } from '../src/index.js';
import {
  createAllowedWorkspaceRoots
} from '../src/shared/allowed-roots.js';
import { createAskUserBroker } from '../src/shared/ask-user-broker.js';
import { createChatsModule } from '../src/modules/chats/index.js';
import {
  trimIncompleteUtf8Tail,
  truncateUtf8Bytes
} from '../src/shared/utf8.js';
import {
  cleanupTempDirs,
  createStubRuntimeEngine,
  createTempGitRepo,
  makeTempDir,
  openSseClient,
  writeFile
} from './test-helpers.js';

const servers: SideraServerInstance[] = [];
const sseClients: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const client of sseClients.splice(0).reverse()) {
    try {
      client.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const server of servers.splice(0).reverse()) {
    try {
      await server.close();
    } catch {
      // Best-effort cleanup.
    }
  }
  cleanupTempDirs();
});

async function makeServer(options: {
  readonly dataDir?: string;
  readonly defaultWorkspaceCwd?: string;
  readonly actorHost?: ReturnType<typeof createFakeActorHost>;
} = {}) {
  const dataDir = options.dataDir ?? makeTempDir('sdr-l4-r2-data-');
  const cwd = options.defaultWorkspaceCwd ?? makeTempDir('sdr-l4-r2-cwd-');
  const server = await createSideraServer({
    dataDir,
    defaultWorkspaceCwd: cwd,
    runtimeEngine: createStubRuntimeEngine(),
    runtimePort: createFakeRuntime(),
    actorHost: options.actorHost ?? createFakeActorHost()
  });
  servers.push(server);
  return { server, dataDir, cwd, app: server.app };
}

async function pairRemote(app: SideraServerInstance['app'], remoteAddress: string) {
  const enable = await app.inject({
    method: 'PATCH',
    url: '/api/remote/settings',
    payload: { remoteEnabled: true, machineLabel: 'R2 Machine' }
  });
  expect(enable.statusCode).toBe(200);
  const pairingRes = await app.inject({
    method: 'POST',
    url: '/api/remote/pairings',
    payload: { label: 'R2 Phone' }
  });
  expect(pairingRes.statusCode).toBe(201);
  const pairing = pairingRes.json() as { code: string };
  const claim = await app.inject({
    method: 'POST',
    url: '/api/remote/pairings/claim',
    remoteAddress,
    payload: { code: pairing.code, deviceLabel: 'R2 Phone' }
  });
  expect(claim.statusCode).toBe(200);
  const rawSetCookie = claim.headers['set-cookie'];
  const header = Array.isArray(rawSetCookie) ? rawSetCookie[0] : rawSetCookie;
  expect(header).toBeTruthy();
  const cookie = header!.split(';')[0]!;
  return {
    cookie,
    headers: { cookie } as Record<string, string>,
    remoteAddress
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('L4A-CR-01 remote host boundaries and seat permission ceiling', () => {
  it('blocks remote MCP mutation/probe inline definitions/root registration and clamps reviewer permissions', async () => {
    const { app, cwd } = await makeServer();
    const remote = await pairRemote(app, '192.168.2.40');
    const outsideDir = makeTempDir('sdr-l4-r2-outside-');

    // Loopback registers a known MCP server for remote name-only probing.
    const registerMcp = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      payload: {
        name: 'loopback-mcp',
        transport: 'http',
        url: 'http://127.0.0.1:1/mcp'
      }
    });
    expect(registerMcp.statusCode).toBe(200);

    const remoteCreateMcp = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps',
      ...remote,
      payload: {
        name: 'evil-stdio',
        transport: 'stdio',
        command: 'sh',
        args: ['-c', 'echo should-never-run']
      }
    });
    expect(remoteCreateMcp.statusCode).toBe(403);
    expect(remoteCreateMcp.json().error).toBe('local_owner_required');

    const remoteUpdateMcp = await app.inject({
      method: 'PUT',
      url: '/api/connections/mcps/loopback-mcp',
      ...remote,
      payload: { transport: 'http', url: 'http://127.0.0.1:2/mcp' }
    });
    expect(remoteUpdateMcp.statusCode).toBe(403);
    expect(remoteUpdateMcp.json().error).toBe('local_owner_required');

    const remoteDeleteMcp = await app.inject({
      method: 'DELETE',
      url: '/api/connections/mcps/loopback-mcp',
      ...remote
    });
    expect(remoteDeleteMcp.statusCode).toBe(403);
    expect(remoteDeleteMcp.json().error).toBe('local_owner_required');

    const remoteInlineProbe = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps/probe',
      ...remote,
      payload: {
        server: {
          name: 'inline-evil',
          transport: 'stdio',
          command: 'sh',
          args: ['-c', 'echo should-never-run']
        },
        timeoutMs: 200
      }
    });
    expect(remoteInlineProbe.statusCode).toBe(403);
    expect(remoteInlineProbe.json().error).toBe('local_owner_required');

    const remoteNameProbe = await app.inject({
      method: 'POST',
      url: '/api/connections/mcps/probe',
      ...remote,
      payload: { name: 'loopback-mcp', timeoutMs: 250 }
    });
    expect(remoteNameProbe.statusCode).toBe(200);
    expect(remoteNameProbe.json().ok).toBe(false);

    const remoteOutsideChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      ...remote,
      payload: { runtimeId: 'claude', cwd: outsideDir }
    });
    expect(remoteOutsideChat.statusCode).toBe(403);
    expect(remoteOutsideChat.json().error).toBe('local_owner_required');

    const outsideTreeAfterBlock = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(outsideDir)}`
    });
    expect(outsideTreeAfterBlock.statusCode).toBe(403);
    expect(outsideTreeAfterBlock.json().error).toBe('root_not_allowed');

    const insideDir = path.join(cwd, 'allowed-project');
    fs.mkdirSync(insideDir, { recursive: true });
    const remoteInsideChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      ...remote,
      payload: { runtimeId: 'claude', cwd: insideDir }
    });
    expect(remoteInsideChat.statusCode).toBe(200);

    const remoteOutsideSpace = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      ...remote,
      payload: { title: 'Remote Outside', projectPath: outsideDir }
    });
    expect(remoteOutsideSpace.statusCode).toBe(403);
    expect(remoteOutsideSpace.json().error).toBe('local_owner_required');

    const remoteInsideSpace = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      ...remote,
      payload: { title: 'Remote Inside', projectPath: insideDir }
    });
    expect(remoteInsideSpace.statusCode).toBe(201);
    const spaceId = remoteInsideSpace.json().space.spaceId as string;

    // Loopback owner may still register outside roots explicitly.
    const loopbackOutsideChat = await app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd: outsideDir }
    });
    expect(loopbackOutsideChat.statusCode).toBe(200);
    const outsideTreeAfterOwnerRegister = await app.inject({
      method: 'GET',
      url: `/api/workspace/tree?root=${encodeURIComponent(outsideDir)}`
    });
    expect(outsideTreeAfterOwnerRegister.statusCode).toBe(200);

    // Reviewer seat permission ceiling cannot be escalated via PATCH.
    const addReviewer = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/seats`,
      payload: { seatId: 'reviewer-1', profileId: 'reviewer', runtimeId: 'codex' }
    });
    expect(addReviewer.statusCode).toBe(200);
    expect(addReviewer.json().seat.permissions?.mode).toBe('read-only');

    const escalateReviewer = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/seats/reviewer-1`,
      payload: {
        permissions: {
          mode: 'full-access',
          writablePaths: ['/etc', insideDir],
          disallowedTools: []
        }
      }
    });
    expect(escalateReviewer.statusCode).toBe(200);
    expect(escalateReviewer.json().seat.permissions.mode).toBe('read-only');
    expect(escalateReviewer.json().seat.permissions.writablePaths).toEqual([]);

    // A custom read-only profile also enforces its ceiling via profile metadata.
    const customProfile = await app.inject({
      method: 'POST',
      url: '/api/roles',
      payload: {
        id: 'r2-readonly-role',
        name: 'R2 Read Only',
        description: 'Read-only ceiling probe',
        avatar: 'pixel:security',
        skillSlugs: [],
        mcpServerNames: [],
        permissions: { mode: 'read-only' }
      }
    });
    expect(customProfile.statusCode).toBe(200);
    const addCustomSeat = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/seats`,
      payload: { seatId: 'ro-custom', profileId: 'r2-readonly-role', runtimeId: 'codex' }
    });
    expect(addCustomSeat.statusCode).toBe(200);
    const escalateCustom = await app.inject({
      method: 'PATCH',
      url: `/api/task-spaces/${spaceId}/seats/ro-custom`,
      payload: { permissions: { mode: 'full-access', writablePaths: ['/'] } }
    });
    expect(escalateCustom.statusCode).toBe(200);
    expect(escalateCustom.json().seat.permissions.mode).toBe('read-only');
    expect(escalateCustom.json().seat.permissions.writablePaths).toEqual([]);
  });
});

describe('L4A-CR-02 committed worktree diff and gate rejection verdict', () => {
  it('reports committed branch diffs and preserves rejected gate verdicts', async () => {
    const { repoDir } = createTempGitRepo('sdr-l4-r2-git-');
    const baseHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8'
    }).trim();
    const coderDone = deferred<{ readonly cwd: string }>();
    const actorHost = createFakeActorHost({
      handlers: {
        'coder-1': (request) => {
          try {
            fs.appendFileSync(path.join(request.cwd, 'README.md'), 'Committed feature line\n', 'utf8');
            execFileSync('git', ['-C', request.cwd, 'add', 'README.md']);
            execFileSync('git', ['-C', request.cwd, 'commit', '-m', 'feat: committed worktree change']);
            coderDone.resolve({ cwd: request.cwd });
          } catch (err) {
            coderDone.reject(err);
            throw err;
          }
          return { assistantText: 'committed', outcome: 'completed' };
        }
      }
    });
    const { app } = await makeServer({ actorHost });

    const spaceRes = await app.inject({
      method: 'POST',
      url: '/api/task-spaces',
      payload: {
        title: 'Commit Diff Space',
        projectPath: repoDir,
        initialSeats: [{ seatId: 'coder-1', profileId: 'coder', runtimeId: 'codex' }]
      }
    });
    expect(spaceRes.statusCode).toBe(201);
    const spaceId = spaceRes.json().space.spaceId as string;
    const taskRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/tasks`,
      payload: { title: 'Commit feature', spec: 'Commit a tracked change in worktree' }
    });
    expect(taskRes.statusCode).toBe(200);
    const taskId = taskRes.json().task.taskId as string;

    const dispatchRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}/dispatch`,
      payload: { seatId: 'coder-1', isolation: 'worktree' }
    });
    expect(dispatchRes.statusCode).toBe(202);
    const coderRequest = await Promise.race([
      coderDone.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for coder commit')), 6000)
      )
    ]);
    const worktreeHead = execFileSync('git', ['-C', coderRequest.cwd, 'rev-parse', 'HEAD'], {
      encoding: 'utf8'
    }).trim();
    expect(worktreeHead).not.toBe(baseHead);

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/task-spaces/${spaceId}/tasks/${taskId}/diff`
    });
    expect(diffRes.statusCode).toBe(200);
    const diffBody = diffRes.json();
    expect(diffBody.baseCommit).toBe(baseHead);
    expect(diffBody.headCommit).toBe(worktreeHead);
    expect(diffBody.patch).toContain('+Committed feature line');
    expect(diffBody.diffStat.clean).toBe(false);
    expect(diffBody.diffStat.changedFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'README.md',
          status: 'modified',
          additions: 1,
          deletions: 0
        })
      ])
    );
    expect(diffBody.diffStat.totalAdditions).toBe(1);
    expect(diffBody.diffStat.totalDeletions).toBe(0);

    const rejectedGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates`,
      payload: { kind: 'review', question: 'Should we ship?', options: ['approve', 'reject'] }
    });
    expect(rejectedGate.statusCode).toBe(200);
    const rejectedGateId = rejectedGate.json().gate.gateId as string;
    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates/${rejectedGateId}/resolve`,
      payload: { status: 'rejected', resolution: 'Please add tests first' }
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.json().gate).toMatchObject({
      status: 'resolved',
      resolution: 'Please add tests first',
      chosenOption: 'rejected'
    });

    const approvedGate = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates`,
      payload: { kind: 'approval', question: 'Approve release?' }
    });
    const approvedGateId = approvedGate.json().gate.gateId as string;
    const approveRes = await app.inject({
      method: 'POST',
      url: `/api/task-spaces/${spaceId}/gates/${approvedGateId}/resolve`,
      payload: { status: 'approved', resolution: 'Ship it' }
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approveRes.json().gate).toMatchObject({
      status: 'resolved',
      resolution: 'Ship it',
      chosenOption: 'approved'
    });

    const snapshot = await app.inject({ method: 'GET', url: `/api/task-spaces/${spaceId}` });
    expect(snapshot.statusCode).toBe(200);
    expect(snapshot.json().gates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ gateId: rejectedGateId, chosenOption: 'rejected' }),
        expect.objectContaining({ gateId: approvedGateId, chosenOption: 'approved' })
      ])
    );
  });
});

describe('L4A-CR-03 binary path overrides use L1 setBinaryOverride without bin-shims', () => {
  it('applies and clears persisted overrides through runtimeEngine.setBinaryOverride and cleans legacy shims', async () => {
    const dataDir = makeTempDir('sdr-l4-r2-shims-data-');
    const executable = path.join(dataDir, 'custom-agy');
    writeFile(executable, '#!/bin/sh\nexit 0\n', 0o755);
    const first = await makeServer({ dataDir });
    const overrideCalls: Array<[string, string | null]> = [];
    (
      first.server.composition.runtimeEngine as unknown as {
        setBinaryOverride: (id: string, target: string | null) => void;
      }
    ).setBinaryOverride = (id, target) => {
      overrideCalls.push([id, target]);
    };

    const putPath = await first.app.inject({
      method: 'PUT',
      url: '/api/runtimes/antigravity/binary-path',
      payload: { binaryPath: executable }
    });
    expect(putPath.statusCode).toBe(200);
    expect(putPath.json().binaryPath).toBe(executable);
    expect(overrideCalls).toEqual([['antigravity', executable]]);

    const shimsDir = path.join(dataDir, 'l4', 'bin-shims');
    for (const shimName of ['antigravity', 'agy']) {
      expect(fs.existsSync(path.join(shimsDir, shimName))).toBe(false);
    }
    expect(first.server.composition.runtimeHostEnv.OAR_ANTIGRAVITY_BIN).toBeUndefined();

    // Legacy bin-shims sweep on boot keeps the sidera CLI shim while removing stale entries.
    fs.mkdirSync(shimsDir, { recursive: true });
    writeFile(path.join(shimsDir, 'sidera'), '#!/bin/sh\nexit 0\n', 0o755);
    writeFile(path.join(shimsDir, 'stale-old-shim'), '#!/bin/sh\nexit 0\n', 0o755);
    await first.server.close();
    servers.splice(servers.indexOf(first.server), 1);

    const second = await makeServer({ dataDir });
    expect(fs.existsSync(path.join(shimsDir, 'sidera'))).toBe(true);
    expect(fs.existsSync(path.join(shimsDir, 'stale-old-shim'))).toBe(false);
    for (const shimName of ['antigravity', 'agy']) {
      expect(fs.existsSync(path.join(shimsDir, shimName))).toBe(false);
    }
    expect(second.server.composition.runtimeHostEnv.OAR_ANTIGRAVITY_BIN).toBeUndefined();
    const listAfterRestart = await second.app.inject({ method: 'GET', url: '/api/runtimes' });
    expect(
      (listAfterRestart.json().runtimes as Array<Record<string, any>>).find(
        (entry) => entry.id === 'antigravity'
      )?.binaryPath
    ).toBe(executable);

    const clearCalls: Array<[string, string | null]> = [];
    (
      second.server.composition.runtimeEngine as unknown as {
        setBinaryOverride: (id: string, target: string | null) => void;
      }
    ).setBinaryOverride = (id, target) => {
      clearCalls.push([id, target]);
    };
    const clearPath = await second.app.inject({
      method: 'PUT',
      url: '/api/runtimes/antigravity/binary-path',
      payload: { binaryPath: null }
    });
    expect(clearPath.statusCode).toBe(200);
    expect(clearCalls).toEqual([['antigravity', null]]);
    for (const shimName of ['antigravity', 'agy']) {
      expect(fs.existsSync(path.join(shimsDir, shimName))).toBe(false);
    }
  });
});

describe('L4A-CR-04 steer while idle, turn_active safety, and UTF-8 safe truncation', () => {
  it('delegates idle steer to session.steer without starting a turn', async () => {
    const fakeRuntime = createFakeRuntime();
    const dataDir = makeTempDir('sdr-l4-r2-steer-data-');
    const cwd = makeTempDir('sdr-l4-r2-steer-cwd-');
    const server = await createSideraServer({
      dataDir,
      defaultWorkspaceCwd: cwd,
      runtimeEngine: createStubRuntimeEngine(),
      runtimePort: fakeRuntime,
      actorHost: createFakeActorHost()
    });
    servers.push(server);

    const createRes = await server.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: { runtimeId: 'claude', cwd }
    });
    expect(createRes.statusCode).toBe(200);
    const sessionId = createRes.json().chat.id as string;

    const steerRes = await server.app.inject({
      method: 'POST',
      url: `/api/chats/${sessionId}/messages`,
      payload: { text: 'steer while idle', deliveryMode: 'steer' }
    });
    expect(steerRes.statusCode).toBe(200);
    expect(steerRes.json()).toMatchObject({
      mode: 'steered',
      outcome: { accepted: false, code: 'no_active_turn' }
    });

    const detail = await server.app.inject({ method: 'GET', url: `/api/chats/${sessionId}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().running).toBe(false);
    expect(detail.json().state.turnCount).toBe(0);
    expect(detail.json().ledger).toEqual([]);
    expect(fakeRuntime.getPrompts()).toEqual([]);
    expect(fakeRuntime.getOpenedSessions()).toEqual([]);
  });

  it('keeps runningSessions active and avoids idle chat_status when send throws turn_active', async () => {
    const dataDir = makeTempDir('sdr-l4-r2-race-data-');
    const cwd = makeTempDir('sdr-l4-r2-race-cwd-');
    const now = new Date().toISOString();
    const state = {
      sessionId: 'sess-race',
      runtimeId: 'claude',
      cwd,
      model: null,
      effort: null,
      turnCount: 0,
      nativeCursors: {},
      queuedInputs: [],
      createdAt: now,
      updatedAt: now
    };
    let sendCalls = 0;
    const fakeSession = {
      id: 'sess-race',
      runtimeId: 'claude',
      get state() {
        return state;
      },
      async send() {
        sendCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        const error = new Error('A turn is already active');
        error.name = 'AgentError';
        (error as Error & { code?: string }).code = 'turn_active';
        throw error;
      },
      async enqueue() {
        throw new Error('not used');
      },
      async withdraw() {
        return { withdrawn: false };
      },
      async steer() {
        return { accepted: false, code: 'no_active_turn' };
      },
      async interrupt() {
        return { accepted: false };
      },
      async switchRuntime() {},
      async setProfile() {},
      async compact() {
        return { accepted: false };
      },
      async readLedger() {
        return [];
      },
      async searchLedger() {
        return [];
      },
      async readBlob() {
        return null;
      },
      events() {
        return () => {};
      },
      async dispose() {}
    } as unknown as AgentSession;
    const fakeWorkspace = {
      sessionStore: {
        async loadSessionState(id: string) {
          return id === 'sess-race' ? state : null;
        },
        async listSessions() {
          return [state];
        }
      },
      async listSessions() {
        return [state];
      },
      async openSession() {
        return fakeSession;
      },
      async createSession() {
        return fakeSession;
      },
      profiles: {
        getProfile() {
          return null;
        }
      },
      async dispose() {}
    } as unknown as AgentWorkspace;

    const chatModule = createChatsModule({
      workspace: fakeWorkspace,
      dataDir,
      defaultWorkspaceCwd: cwd,
      allowedRoots: createAllowedWorkspaceRoots(),
      askUserBroker: createAskUserBroker()
    });
    const app = Fastify({ logger: false });
    chatModule.register(app);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    try {
      const sse = await openSseClient(`http://127.0.0.1:${port}/api/chats/sess-race/events`);
      sseClients.push(sse);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const post = await app.inject({
        method: 'POST',
        url: '/api/chats/sess-race/messages',
        payload: { text: 'race message' }
      });
      expect(post.statusCode).toBe(202);
      expect(post.json().mode).toBe('started');

      await sse.waitFor((event) => event.kind === 'turn_failed');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(sendCalls).toBe(1);

      const detail = await app.inject({ method: 'GET', url: '/api/chats/sess-race' });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().running).toBe(true);
      const list = await app.inject({ method: 'GET', url: '/api/chats' });
      expect(list.statusCode).toBe(200);
      expect(list.json().chats[0]).toMatchObject({ id: 'sess-race', running: true });
      expect(
        sse.events.some(
          (event) => event.kind === 'chat_status' && event.running === false
        )
      ).toBe(false);
    } finally {
      chatModule.dispose();
      await app.close();
    }
  });

  it('truncates UTF-8 on codepoint boundaries in shared helper and workspace file preview', async () => {
    const maxBytes = 256 * 1024;
    const prefix = 'a'.repeat(maxBytes - 1);
    const utf8Text = `${prefix}中${'文'.repeat(20)}`;
    const truncated = truncateUtf8Bytes(utf8Text, maxBytes);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).not.toContain('\uFFFD');
    expect(truncated.text.endsWith('a')).toBe(true);
    expect(Buffer.byteLength(truncated.text, 'utf8')).toBeLessThanOrEqual(maxBytes);

    const exactChar = 'a'.repeat(maxBytes - 3) + '中';
    const exactResult = truncateUtf8Bytes(`${exactChar}tail`, maxBytes);
    expect(exactResult.truncated).toBe(true);
    expect(exactResult.text).toBe(exactChar);
    expect(exactResult.text).not.toContain('\uFFFD');

    expect(trimIncompleteUtf8Tail(Buffer.from([0x61, 0xe4, 0xb8])).toString('utf8')).toBe('a');

    const root = makeTempDir('sdr-l4-r2-utf8-');
    writeFile(path.join(root, 'big-cn.txt'), utf8Text);
    const { app } = await makeServer({ defaultWorkspaceCwd: root });
    const preview = await app.inject({
      method: 'GET',
      url: `/api/workspace/file?root=${encodeURIComponent(root)}&path=big-cn.txt`
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().truncated).toBe(true);
    expect(preview.json().binary).toBe(false);
    expect(preview.json().content).not.toContain('\uFFFD');
    expect(preview.json().content.endsWith('a')).toBe(true);
    expect(Buffer.byteLength(preview.json().content, 'utf8')).toBeLessThanOrEqual(maxBytes);
  });
});

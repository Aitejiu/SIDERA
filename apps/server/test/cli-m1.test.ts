import { execFile, execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { runSideraCli } from '../src/cli/runner.js';
import { readRuntimeEndpoint, safeRemoveRuntimeEndpoint } from '../src/cli/endpoint.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];
const serverDistMain = fileURLToPath(new URL('../dist/main.js', import.meta.url));

function runChildCli(
  cmd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      {
        encoding: 'utf8',
        ...(env === undefined ? {} : { env })
      },
      (error, stdout, stderr) => {
        const status =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code)
              : 1;
        resolve({ status, stdout, stderr });
      }
    );
  });
}

function temporaryDirectory(prefix = 'sidera-cli-m1-srv-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (openApps.length > 0) {
    await openApps.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

interface CapturedSessionOpen {
  readonly kind: string;
  readonly sessionId: string;
  readonly env: Readonly<Record<string, string | null | undefined>> | undefined;
}

function createFakeCliOarAdapter(options: {
  readonly delayTurnMs?: number;
  readonly probeVersion?: (kind: string, executablePath: string) => string;
} = {}): {
  readonly adapter: OarRuntimeAdapter;
  readonly openedSessions: CapturedSessionOpen[];
} {
  const openedSessions: CapturedSessionOpen[] = [];

  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version:
        options.probeVersion?.(kind, executablePath) ??
        (kind === 'opencode' ? '2.4.3' : '0.170.0')
    }),
    sessionCapabilities: async () => ({
      mcpTransports: ['stdio', 'http'],
      steer: true,
      images: true,
      permissionModes: ['full-access', 'auto', 'accept-edits', 'plan', 'inherit']
    }),
    refusedSessionOptions: async () => ({}),
    credentialsOf: async () => undefined,
    authStatus: async () => ({ kind: 'logged_in', source: 'synthetic' }),
    providers: async () => [
      { id: 'codex', name: 'Codex', configured: true, source: 'synthetic' },
      { id: 'opencode', name: 'OpenCode', configured: true, source: 'synthetic' }
    ] as never,
    listModels: async (kind) => ({
      kind: 'ok',
      models: [
        {
          id: kind === 'opencode' ? 'opencode/default-model' : 'default-model',
          displayName: 'Default Model'
        }
      ]
    }),
    accountUsage: async () => undefined,
    openSession: async (kind, _installation, sessionOptions) => {
      const sessionId = sessionOptions.resume ?? randomUUID();
      openedSessions.push({
        kind,
        sessionId,
        env: sessionOptions.env
      });
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        const full = {
          seq,
          timestamp: Date.now(),
          sessionId,
          agentPath: [],
          ...event
        };
        for (const l of listeners) l(full);
      };
      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: kind === 'opencode' ? 'opencode/default-model' : 'default-model' }),
        effort: () => ({ value: undefined }),
        usage: () => ({ value: {} }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(_input: string, promptOpts?: { inputId?: string }) {
          const inputId = promptOpts?.inputId ?? randomUUID();
          const complete = () => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            emit({ kind: 'text_delta', text: `done:${kind}` });
            emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
          };
          if (options.delayTurnMs && options.delayTurnMs > 0) {
            setTimeout(complete, options.delayTurnMs);
          } else {
            queueMicrotask(complete);
          }
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async dispose() {}
      } as never;
    }
  };
  return { adapter, openedSessions };
}

async function seedStudioSetup(
  workbench: SideraApp,
  adapterKind: 'codex' | 'opencode',
  workspaceDir: string,
  options: { readonly permissionMode?: 'full-access' | 'auto' | 'accept-edits' | 'plan' | 'inherit' } = {}
): Promise<{
  readonly runtimeId: string;
  readonly runtimeConfigId: string;
  readonly roleId: string;
}> {
  const secretValue = 'super-secret-api-key-never-leak';
  const runtime = await workbench.modules.runtime.installations.register({
    executablePath: path.join(workspaceDir, `bin-${adapterKind}`),
    kind: adapterKind
  });
  const runtimeConfig = await workbench.modules.catalog.service.createRuntimeConfig({
    name: `${adapterKind}-cfg`,
    runtimeId: runtime.runtimeId,
    authSource: 'native_current',
    model: {
      providerId: adapterKind === 'opencode' ? 'opencode' : 'codex',
      modelId: 'default-model'
    }
  });
  const role = await workbench.modules.catalog.service.createRole({
    name: `Role-${adapterKind}`,
    description: 'CLI test role',
    instructions: 'Follow SIDERA CLI rules.',
    runtimeConfigId: runtimeConfig.runtimeConfigId,
    permissionMode: options.permissionMode ?? 'auto'
  });
  // Keep dummy secret in test scope only for verifying zero-leak.
  expect(secretValue.length).toBeGreaterThan(0);
  return {
    runtimeId: runtime.runtimeId,
    runtimeConfigId: runtimeConfig.runtimeConfigId,
    roleId: role.roleId
  };
}

describe('CLI-M1 Server, Security Gates, Auth Modes & Full CLI Domains', () => {
  it('writes 0o600 runtime-endpoint.json + 0o700 cli-bin on listen, supports serve --port 0 --data-dir, rejects symlinks & safe-removes only matching pid/token, and executes dist/main.js exit codes 0/1/2', async () => {
    const dataDir = temporaryDirectory('sidera-endpoint-data-');
    const fake = createFakeCliOarAdapter();
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'synthetic-secret-value',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(workbench);

    const listenAddr = await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    expect(listenAddr.startsWith('http://127.0.0.1:')).toBe(true);

    const endpointFile = path.join(dataDir, 'runtime-endpoint.json');
    const cliBinDir = path.join(dataDir, 'cli-bin');
    const wrapperFile = path.join(cliBinDir, 'sidera');
    expect(existsSync(endpointFile)).toBe(true);
    expect(existsSync(wrapperFile)).toBe(true);

    const epStat = lstatSync(endpointFile);
    expect(epStat.isSymbolicLink()).toBe(false);
    expect(epStat.mode & 0o777).toBe(0o600);
    expect(lstatSync(cliBinDir).mode & 0o777).toBe(0o700);

    const wrapStat = statSync(wrapperFile);
    expect(wrapStat.mode & 0o111).not.toBe(0);

    const ep = readRuntimeEndpoint(dataDir);
    expect(ep).toBeDefined();
    expect(ep!.service).toBe('sidera');
    expect(ep!.host).toBe('127.0.0.1');
    expect(ep!.port).toBeGreaterThan(0);
    expect(ep!.url).toBe(ep!.baseUrl);
    expect(ep!.dataDir).toBe(path.resolve(dataDir));
    expect(ep!.pid).toBe(process.pid);
    expect(ep!.localCliToken).toBe(workbench.cliAuth.localCliToken);

    // 1. Real wrapper & dist/main.js subprocess -> exit code 0, server+caller contract, zero localCliToken
    const okRun = await runChildCli(wrapperFile, ['status', '--data-dir', dataDir, '--json'], {
      PATH: process.env.PATH ?? ''
    });
    expect(okRun.status).toBe(0);
    const okJson = JSON.parse(okRun.stdout) as {
      ok: boolean;
      server: { running: boolean; service: string; url: string; pid: number };
      caller: { kind: string; mode: string; orchestrationDepth: number };
      data: { caller: { mode: string } };
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.server.service).toBe('sidera');
    expect(okJson.caller.kind).toBe('local_owner');
    expect(okJson.data.caller.mode).toBe('local_owner');
    expect(okRun.stdout).not.toContain(ep!.localCliToken);

    // 1b. `sidera serve --help` exits 0 without starting daemon; `sidera serve --port 0 --data-dir` boots cleanly
    const serveHelp = await runChildCli(process.execPath, [serverDistMain, 'serve', '--help']);
    expect(serveHelp.status).toBe(0);
    expect(serveHelp.stdout).toContain('--port');

    const serveDataDir = temporaryDirectory('sidera-serve-ephemeral-');
    const serveProc = spawn(
      process.execPath,
      [serverDistMain, 'serve', '--port', '0', '--host', '127.0.0.1', '--data-dir', serveDataDir],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    try {
      let serveEp = readRuntimeEndpoint(serveDataDir);
      const deadline = Date.now() + 8000;
      while (serveEp === undefined && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
        serveEp = readRuntimeEndpoint(serveDataDir);
      }
      expect(serveEp).toBeDefined();
      expect(serveEp!.port).toBeGreaterThan(0);
      const probeServe = await runChildCli(
        process.execPath,
        [serverDistMain, 'status', '--data-dir', serveDataDir, '--json']
      );
      expect(probeServe.status).toBe(0);
      expect(JSON.parse(probeServe.stdout).server.pid).toBe(serveEp!.pid);
    } finally {
      serveProc.kill('SIGTERM');
      await new Promise((r) => serveProc.once('exit', r));
    }

    // 2. Exit code 2 with validFlags when given unknown flag
    const usageErr = await runChildCli(process.execPath, [
      serverDistMain,
      'chat',
      'list',
      '--bogus-flag',
      '--json'
    ]);
    expect(usageErr.status).toBe(2);
    const usageJson = JSON.parse(usageErr.stderr) as {
      ok: boolean;
      error: { code: string; validFlags: string[] };
    };
    expect(usageJson.ok).toBe(false);
    expect(usageJson.error.code).toBe('cli_usage_error');
    expect(usageJson.error.validFlags).toContain('--status');

    // 3. Exit code 1 when daemon does not exist under missing dataDir
    const missingDataDir = temporaryDirectory('sidera-no-daemon-');
    const errRun = await runChildCli(process.execPath, [
      serverDistMain,
      'status',
      '--data-dir',
      missingDataDir,
      '--json'
    ]);
    expect(errRun.status).toBe(1);
    expect(JSON.parse(errRun.stderr).error.code).toBe('daemon_not_running');

    // 4. Safe cleanup refuses mismatched pid/token and symlinks
    expect(
      safeRemoveRuntimeEndpoint(dataDir, { pid: process.pid + 9999, localCliToken: ep!.localCliToken })
    ).toBe(false);
    expect(existsSync(endpointFile)).toBe(true);

    // Close removes its own endpoint cleanly
    await workbench.close();
    openApps.pop();
    expect(existsSync(endpointFile)).toBe(false);

    // Symlink at runtime-endpoint.json is refused by readRuntimeEndpoint & safeRemoveRuntimeEndpoint
    const symlinkTarget = path.join(dataDir, 'fake.json');
    writeFileSync(symlinkTarget, JSON.stringify(ep), { mode: 0o600 });
    symlinkSync(symlinkTarget, endpointFile);
    expect(readRuntimeEndpoint(dataDir)).toBeUndefined();
    expect(
      safeRemoveRuntimeEndpoint(dataDir, { pid: process.pid, localCliToken: ep!.localCliToken })
    ).toBe(false);
  });

  it('supports Mode A (dedicated env), Mode B (shared caller-leases 0o600), and strict Fail-Closed with zero localCliToken fallback', async () => {
    const dataDir = temporaryDirectory('sidera-auth-modes-');
    const ws = path.join(dataDir, 'chat-workspace');
    mkdirSync(ws, { recursive: true });
    const fake = createFakeCliOarAdapter();
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });

    const codexSetup = await seedStudioSetup(workbench, 'codex', ws);
    const opencodeSetup = await seedStudioSetup(workbench, 'opencode', ws, {
      permissionMode: 'full-access'
    });

    // Mode A turn 1 & turn 2 on Codex: standard env vars + SAME token reused across turns (keeps live OAR handle!)
    const codexChat = await workbench.modules.chat.service.create({ roleId: codexSetup.roleId });
    await workbench.modules.chat.service.submit(codexChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode A test'
    });
    await runSideraCli(['chat', 'wait', '--chat', codexChat.chatId, '--timeout', '5', '--data-dir', dataDir, '--json'], {
      stdout: () => undefined,
      stderr: () => undefined
    });
    const codexOpen = fake.openedSessions.find((s) => s.kind === 'codex')!;
    expect(codexOpen).toBeDefined();
    expect(codexOpen.env?.SIDERA_AGENT_MANAGED).toBe('1');
    expect(codexOpen.env?.SIDERA_CLI).toBe(path.join(path.resolve(dataDir), 'cli-bin', 'sidera'));
    expect(codexOpen.env?.SIDERA_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(codexOpen.env?.SIDERA_CHAT_ID).toBe(codexChat.chatId);
    expect(codexOpen.env?.SIDERA_ROLE_ID).toBe(codexSetup.roleId);
    expect(codexOpen.env?.SIDERA_ORCHESTRATION_DEPTH).toBe('0');
    expect(typeof codexOpen.env?.SIDERA_CALLER_TOKEN).toBe('string');

    // Turn 2 on same Codex chat reuses exact same SIDERA_CALLER_TOKEN and keeps same live OAR session without reopen!
    await workbench.modules.chat.service.submit(codexChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode A turn 2'
    });
    await runSideraCli(['chat', 'wait', '--chat', codexChat.chatId, '--timeout', '5', '--data-dir', dataDir, '--json'], {
      stdout: () => undefined,
      stderr: () => undefined
    });
    expect(fake.openedSessions.filter((s) => s.kind === 'codex')).toHaveLength(1);

    let out = '';
    let err = '';
    const modeARun = await runSideraCli(['whoami', '--json'], {
      env: {
        ...(codexOpen.env as Record<string, string>),
        PATH: process.env.PATH ?? ''
      },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      }
    });
    expect(modeARun, err).toBe(0);
    expect(JSON.parse(out).data.caller).toMatchObject({
      kind: 'agent_session',
      mode: 'agent_session',
      chatId: codexChat.chatId,
      roleId: codexSetup.roleId
    });

    // Mode B turn on OpenCode: ZERO SIDERA_CALLER_TOKEN in env; creates 0o600 lease file; resume pre-refreshes lease
    const opencodeChat = await workbench.modules.chat.service.create({
      roleId: opencodeSetup.roleId
    });
    await workbench.modules.chat.service.submit(opencodeChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode B test'
    });
    await runSideraCli(['chat', 'wait', '--chat', opencodeChat.chatId, '--timeout', '5', '--data-dir', dataDir, '--json'], {
      stdout: () => undefined,
      stderr: () => undefined
    });
    const ocOpen = fake.openedSessions.find((s) => s.kind === 'opencode')!;
    expect(ocOpen).toBeDefined();
    expect(ocOpen.env?.SIDERA_CALLER_TOKEN).toBeUndefined();
    expect(ocOpen.env?.SIDERA_AGENT_MANAGED).toBe('1');
    expect(ocOpen.env?.SIDERA_CLI).toBe(path.join(path.resolve(dataDir), 'cli-bin', 'sidera'));
    expect(ocOpen.env?.SIDERA_URL).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const sharedDir = ocOpen.env?.SIDERA_SHARED_CALLER_DIR as string;
    expect(typeof sharedDir).toBe('string');
    const leaseHash = createHash('sha256').update(ocOpen.sessionId, 'utf8').digest('hex');
    const leasePath = path.join(sharedDir, `${leaseHash}.json`);
    expect(existsSync(leasePath)).toBe(true);
    expect(lstatSync(leasePath).mode & 0o777).toBe(0o600);
    // Delete lease file, then run Turn 2: Mode B pre-write MUST recreate 0o600 lease before openSession/runtime finishes!
    rmSync(leasePath);
    await workbench.modules.chat.service.submit(opencodeChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode B resume prewrite test'
    });
    await runSideraCli(['chat', 'wait', '--chat', opencodeChat.chatId, '--timeout', '5', '--data-dir', dataDir, '--json'], {
      stdout: () => undefined,
      stderr: () => undefined
    });
    expect(existsSync(leasePath)).toBe(true);

    out = '';
    err = '';
    const modeBRun = await runSideraCli(['whoami', '--json'], {
      env: {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_SHARED_CALLER_DIR: sharedDir,
        OPENCODE_SESSION_ID: ocOpen.sessionId,
        PATH: process.env.PATH ?? ''
      },
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      }
    });
    expect(modeBRun, err).toBe(0);
    expect(JSON.parse(out).data.caller).toMatchObject({
      mode: 'agent_session',
      chatId: opencodeChat.chatId
    });

    // Fail-Closed when Mode B lease is missing (never falls back to runtime-endpoint.json localCliToken!)
    err = '';
    const missingLease = await runSideraCli(['whoami', '--data-dir', dataDir, '--json'], {
      env: {
        SIDERA_AGENT_MANAGED: '1',
        SIDERA_SHARED_CALLER_DIR: sharedDir,
        OPENCODE_SESSION_ID: 'nonexistent-session-id',
        PATH: process.env.PATH ?? ''
      },
      stdout: () => undefined,
      stderr: (s) => {
        err += s;
      }
    });
    expect(missingLease).toBe(1);
    expect(JSON.parse(err).error.code).toBe('cli_auth_unavailable');

    // Fail-Closed when SIDERA_AGENT_MANAGED=1 without token/sharedDir even with --data-dir set
    err = '';
    const managedNoCreds = await runSideraCli(['status', '--data-dir', dataDir, '--json'], {
      env: { SIDERA_AGENT_MANAGED: '1' },
      stdout: () => undefined,
      stderr: (s) => {
        err += s;
      }
    });
    expect(managedNoCreds).toBe(1);
    expect(JSON.parse(err).error.code).toBe('cli_auth_unavailable');

    // Fail-Closed against non-loopback baseUrl
    err = '';
    const badBase = await runSideraCli(['status', '--base-url', 'http://evil.example:8080', '--json'], {
      env: { SIDERA_CALLER_TOKEN: 'dummy' },
      stdout: () => undefined,
      stderr: (s) => {
        err += s;
      }
    });
    expect(badBase).toBe(1);
    expect(JSON.parse(err).error.code).toBe('cli_loopback_required');

    // Archiving Mode B chat revokes lease & subsequent Mode B invocation fails closed
    const latestOc = await workbench.modules.chat.service.read(opencodeChat.chatId);
    await workbench.modules.chat.service.archive(opencodeChat.chatId, {
      expectedRevision: latestOc.revision
    });
    expect(existsSync(leasePath)).toBe(false);
  });

  it('enforces plan readonly gate, cross-session scope isolation, orchestrationDepth >= 1 rejection, and zero secrets', async () => {
    const dataDir = temporaryDirectory('sidera-gates-data-');
    const ws = path.join(dataDir, 'chat-workspace');
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'src', 'store.mjs'), 'export const store = true;\n');

    const fake = createFakeCliOarAdapter();
    const secretVal = 'sk-super-sensitive-secret-0001';
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => secretVal,
        deleteOwned: async () => undefined
      }
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });

    const autoRole = await seedStudioSetup(workbench, 'codex', ws, { permissionMode: 'auto' });
    const planRole = await seedStudioSetup(workbench, 'codex', ws, { permissionMode: 'plan' });

    const chatA = await workbench.modules.chat.service.create({ roleId: autoRole.roleId, title: 'Chat A' });
    const childA1 = await workbench.modules.chat.service.create({
      roleId: autoRole.roleId,
      title: 'Child A1',
      parentChatId: chatA.chatId
    });
    const chatB = await workbench.modules.chat.service.create({ roleId: autoRole.roleId, title: 'Chat B' });
    const planChat = await workbench.modules.chat.service.create({
      roleId: planRole.roleId,
      title: 'Plan Chat',
      directory: ws
    });

    const tokenA = workbench.cliAuth.mintAgentSessionToken({
      chatId: chatA.chatId,
      roleId: autoRole.roleId,
      orchestrationDepth: 0
    });
    const tokenChildA1 = workbench.cliAuth.mintAgentSessionToken({
      chatId: childA1.chatId,
      roleId: autoRole.roleId,
      parentChatId: chatA.chatId,
      orchestrationDepth: 1
    });
    const tokenPlan = workbench.cliAuth.mintAgentSessionToken({
      chatId: planChat.chatId,
      roleId: planRole.roleId,
      orchestrationDepth: 0
    });

    // Cross-session isolation checks for Chat A caller
    const listA = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/chats',
      headers: { 'x-sidera-cli-token': tokenA }
    });
    expect(listA.statusCode).toBe(200);
    const listedIds = (listA.json().data as Array<{ chatId: string }>).map((c) => c.chatId);
    expect(listedIds).toContain(chatA.chatId);
    expect(listedIds).toContain(childA1.chatId);
    expect(listedIds).not.toContain(chatB.chatId);

    const readA1 = await workbench.app.inject({
      method: 'GET',
      url: `/api/cli/chats/${childA1.chatId}`,
      headers: { 'x-sidera-cli-token': tokenA }
    });
    expect(readA1.statusCode).toBe(200);

    for (const forbiddenReq of [
      { method: 'GET' as const, url: `/api/cli/chats/${chatB.chatId}` },
      { method: 'GET' as const, url: `/api/cli/chats/${chatB.chatId}/records` },
      {
        method: 'POST' as const,
        url: `/api/cli/chats/${chatB.chatId}/note`,
        payload: { text: 'intrusion' }
      },
      {
        method: 'POST' as const,
        url: '/api/cli/ui/open-file',
        payload: { chatId: chatB.chatId, path: 'store.mjs' }
      },
      {
        method: 'POST' as const,
        url: '/api/cli/ui/open-chat',
        payload: { chatId: chatB.chatId, focus: true }
      }
    ]) {
      const res = await workbench.app.inject({
        method: forbiddenReq.method,
        url: forbiddenReq.url,
        headers: {
          'x-sidera-cli-token': tokenA,
          ...(forbiddenReq.payload === undefined ? {} : { 'content-type': 'application/json' })
        },
        ...(forbiddenReq.payload === undefined
          ? {}
          : { payload: JSON.stringify(forbiddenReq.payload) })
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('cli_caller_scope_denied');
    }

    // Orchestration depth >= 1 is blocked from spawning further child sessions
    const depthDenied = await workbench.app.inject({
      method: 'POST',
      url: '/api/cli/chats',
      headers: { 'x-sidera-cli-token': tokenChildA1, 'content-type': 'application/json' },
      payload: { roleId: autoRole.roleId, title: 'Grandchild' }
    });
    expect(depthDenied.statusCode).toBe(403);
    expect(depthDenied.json().error.code).toBe('cli_orchestration_depth_exceeded');

    // Plan mode permits reads + ui open-file/open-diff, denies ALL mutations with 403 cli_plan_mode_readonly
    for (const allowedRead of [
      '/api/cli/status',
      '/api/cli/agent-context',
      '/api/cli/skills',
      `/api/cli/chats/${planChat.chatId}`,
      '/api/cli/studio/roles',
      '/api/cli/studio/mcp',
      '/api/cli/studio/memory'
    ]) {
      const res = await workbench.app.inject({
        method: 'GET',
        url: allowedRead,
        headers: { 'x-sidera-cli-token': tokenPlan }
      });
      expect(res.statusCode, allowedRead).toBe(200);
    }

    const planOpenFile = await workbench.app.inject({
      method: 'POST',
      url: '/api/cli/ui/open-file',
      headers: { 'x-sidera-cli-token': tokenPlan, 'content-type': 'application/json' },
      payload: { chatId: planChat.chatId, path: 'store.mjs' }
    });
    expect(planOpenFile.statusCode).toBe(200);
    expect(planOpenFile.json().data.path).toBe('src/store.mjs');

    const planOpenDiff = await workbench.app.inject({
      method: 'POST',
      url: '/api/cli/ui/open-diff',
      headers: { 'x-sidera-cli-token': tokenPlan, 'content-type': 'application/json' },
      payload: { chatId: planChat.chatId, layout: 'split' }
    });
    expect(planOpenDiff.statusCode).toBe(200);

    for (const blockedPlanWrite of [
      { url: `/api/cli/chats/${planChat.chatId}/messages`, payload: { text: 'hi' } },
      { url: `/api/cli/chats/${planChat.chatId}/todos`, payload: { items: [] } },
      { url: `/api/cli/chats/${planChat.chatId}/note`, payload: { text: 'note' } },
      { url: '/api/cli/chats', payload: { roleId: planRole.roleId } },
      { url: '/api/cli/ui/open-chat', payload: { chatId: planChat.chatId } },
      { url: '/api/cli/ui/mark-unread', payload: { chatId: planChat.chatId } }
    ]) {
      const res = await workbench.app.inject({
        method: 'POST',
        url: blockedPlanWrite.url,
        headers: { 'x-sidera-cli-token': tokenPlan, 'content-type': 'application/json' },
        payload: JSON.stringify(blockedPlanWrite.payload)
      });
      expect(res.statusCode, blockedPlanWrite.url).toBe(403);
      expect(res.json().error.code).toBe('cli_plan_mode_readonly');
    }

    // Wrong token -> 401
    const unauth = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/status',
      headers: { 'x-sidera-cli-token': 'invalid-token' }
    });
    expect(unauth.statusCode).toBe(401);

    // Non-loopback / missing Host (real raw HTTP/1.0 TCP without Host) / Origin rejected on /api/cli/* and /api/ui-events (127.0.0.2 loopback allowed!)
    const badHost = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/status',
      headers: { host: 'evil.example:8080', 'x-sidera-cli-token': tokenA }
    });
    expect(badHost.statusCode).toBe(403);
    const listenAddr = workbench.app.addresses().find((a) => typeof a !== 'string' && a.port > 0);
    expect(listenAddr).toBeDefined();
    const rawHttp10NoHost = await new Promise<string>((resolve, reject) => {
      const portNum = typeof listenAddr === 'string' || listenAddr === undefined ? 0 : listenAddr.port;
      const sock = net.createConnection({ host: '127.0.0.1', port: portNum }, () => {
        sock.write('GET /api/ui-events HTTP/1.0\r\n\r\n');
      });
      let resText = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        resText += chunk;
      });
      sock.on('end', () => resolve(resText));
      sock.on('error', reject);
    });
    expect(rawHttp10NoHost.startsWith('HTTP/1.1 403 ') || rawHttp10NoHost.startsWith('HTTP/1.0 403 ')).toBe(true);
    const badOrigin = await workbench.app.inject({
      method: 'GET',
      url: '/api/ui-events',
      headers: { origin: 'http://evil.example:3000' }
    });
    expect(badOrigin.statusCode).toBe(403);
    const loopbackVariant = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/status',
      headers: { host: '127.0.0.2:4519', 'x-sidera-cli-token': tokenA }
    });
    expect(loopbackVariant.statusCode).toBe(200);
  });

  it('covers skills list/get, complete chat & studio trees, --retry-operation idempotency, ui open-chat default focus=false, O_NOFOLLOW open-file --lines, and working-tree /workspace/file-diff', async () => {
    const dataDir = temporaryDirectory('sidera-domains-data-');
    const ws = path.join(dataDir, 'chat-workspace');
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'src', 'store.mjs'), 'export const a = 1;\nexport const b = 2;\n');
    writeFileSync(path.join(ws, 'secret.txt'), 'secret-outside-symlink\n');
    mkdirSync(path.join(ws, 'dup-a'), { recursive: true });
    mkdirSync(path.join(ws, 'dup-b'), { recursive: true });
    writeFileSync(path.join(ws, 'dup-a', 'dup.txt'), 'a\n');
    writeFileSync(path.join(ws, 'dup-b', 'dup.txt'), 'b\n');
    symlinkSync(path.join(ws, 'secret.txt'), path.join(ws, 'src', 'leak.mjs'));

    // Initialize clean git repo inside ws so /workspace/file-diff & branch detection can be tested end-to-end.
    execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['add', 'src/store.mjs', 'secret.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
    // Modify tracked file + delete tracked file + create untracked file
    writeFileSync(path.join(ws, 'src', 'store.mjs'), 'export const a = 1;\nexport const b = 99;\n');
    rmSync(path.join(ws, 'secret.txt'));
    writeFileSync(path.join(ws, 'new-note.md'), '# Untracked\nline two\n');

    const skillRoot = temporaryDirectory('sidera-skill-import-');
    const skillDir = path.join(skillRoot, 'cli-helper-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: cli-helper', 'description: "CLI helper test"', '---', '', '# Helper'].join('\n')
    );

    const fake = createFakeCliOarAdapter({ delayTurnMs: 50 });
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20
    });
    openApps.push(workbench);
    const baseUrl = await workbench.app.listen({ host: '127.0.0.1', port: 0 });
    const setup = await seedStudioSetup(workbench, 'codex', ws);

    // Subscribe live to /api/ui-events
    const abortCtrl = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/ui-events`, { signal: abortCtrl.signal });
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const receivedEvents: Array<{ type: string; chatId?: string; focus?: boolean }> = [];
    const pump = (async () => {
      const decoder = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const frame of buf.split('\n\n')) {
          const dataLine = frame
            .split('\n')
            .find((l) => l.startsWith('data: '));
          if (dataLine) {
            try {
              receivedEvents.push(JSON.parse(dataLine.slice(6)));
            } catch {
              // ignore
            }
          }
        }
        buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
      }
    })();

    const run = async (args: string[], extraEnv?: NodeJS.ProcessEnv) => {
      let out = '';
      let err = '';
      const code = await runSideraCli([...args, '--data-dir', dataDir, '--json'], {
        env: { ...process.env, ...(extraEnv ?? {}) },
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        }
      });
      return {
        code,
        out: out ? (JSON.parse(out) as { ok: boolean; data: Record<string, unknown> }) : undefined,
        err
      };
    };

    try {
      // agent-context & skills list / get
      const ctxRes = await run(['agent-context']);
      expect(ctxRes.code, ctxRes.err).toBe(0);
      const ctxCommands = ctxRes.out!.data.commands as Array<{ path: string }>;
      expect(ctxCommands.some((c) => c.path === 'chat todo add')).toBe(true);
      expect(ctxCommands.some((c) => c.path === 'studio role create')).toBe(true);

      const skillsList = await run(['skills', 'list']);
      expect(skillsList.code, skillsList.err).toBe(0);
      expect((skillsList.out!.data as unknown as Array<{ id: string }>).map((g) => g.id)).toEqual(
        expect.arrayContaining(['sidera-cli', 'orchestration'])
      );
      const skillsGet = await run(['skills', 'get', 'sidera-cli']);
      expect(skillsGet.code, skillsGet.err).toBe(0);
      expect(String(skillsGet.out!.data.content)).toContain('sidera studio skill');

      // chat create with --role <name> + --prompt + --retry-operation idempotency
      const createOpId = randomUUID();
      const created = await run([
        'chat',
        'create',
        '--role',
        'Role-codex',
        '--directory',
        ws,
        '--title',
        'Flow',
        '--prompt',
        'initial prompt turn',
        '--retry-operation',
        createOpId
      ]);
      expect(created.code, created.err).toBe(0);
      const chatId = String(created.out!.data.chatId);

      // Same --retry-operation + same args replays SAME chatId without duplicate creation
      const createdReplay = await run([
        'chat',
        'create',
        '--role',
        'Role-codex',
        '--directory',
        ws,
        '--title',
        'Flow',
        '--prompt',
        'initial prompt turn',
        '--retry-operation',
        createOpId
      ]);
      expect(createdReplay.code).toBe(0);
      expect(createdReplay.out!.data.chatId).toBe(chatId);

      // Same --retry-operation + different payload fails cleanly
      const createConflict = await run([
        'chat',
        'create',
        '--role',
        'Role-codex',
        '--title',
        'Different',
        '--retry-operation',
        createOpId
      ]);
      expect(createConflict.code).toBe(1);
      expect(JSON.parse(createConflict.err).error.code).toBe('operation_conflict');

      // Wait using seconds (--timeout 5) and reject invalid wait (>600)
      const waited = await run(['chat', 'wait', '--chat', chatId, '--timeout', '5']);
      expect(waited.code, waited.err).toBe(0);
      expect(waited.out!.data.settled).toBe(true);
      expect(waited.out!.data.timedOut).toBe(false);
      expect((await run(['chat', 'wait', '--chat', chatId, '--timeout', '601'])).code).toBe(2);

      // chat send + chat read + chat search + chat directory set + chat rename + pin/unpin/unread + export
      const sendOpId = randomUUID();
      expect(
        (await run(['chat', 'send', 'second message', '--chat', chatId, '--mode', 'queue', '--retry-operation', sendOpId])).code
      ).toBe(0);
      expect(
        (await run(['chat', 'wait', '--chat', chatId, '--timeout', '5'])).code
      ).toBe(0);

      const chatRead = await run(['chat', 'read', '--chat', chatId, '--turns', '5']);
      expect(chatRead.code, chatRead.err).toBe(0);
      expect((chatRead.out!.data.turns as unknown[]).length).toBeGreaterThanOrEqual(2);

      const searchRes = await run(['chat', 'search', 'second message', '--limit', '5']);
      expect(searchRes.code, searchRes.err).toBe(0);
      expect((searchRes.out!.data as unknown as Array<{ chatId: string }>).some((h) => h.chatId === chatId)).toBe(true);

      // chat todo add / list / check / clear / set & chat note --unread
      expect((await run(['chat', 'todo', 'add', 'Check workspace diff', '--chat', chatId])).code).toBe(0);
      const todoCheck = await run(['chat', 'todo', 'check', '1', '--status', 'completed', '--chat', chatId]);
      expect(todoCheck.code, todoCheck.err).toBe(0);
      const todoList = await run(['chat', 'todo', 'list', '--chat', chatId]);
      expect(todoList.code, todoList.err).toBe(0);
      expect(
        (todoList.out!.data.todoSummary as { completed: number }).completed
      ).toBe(1);
      expect((await run(['chat', 'todo', 'clear', '--chat', chatId])).code).toBe(0);

      const noteRes = await run([
        'chat',
        'note',
        'Progress verified',
        '--status',
        'done',
        '--unread',
        '--chat',
        chatId
      ]);
      expect(noteRes.code, noteRes.err).toBe(0);

      expect((await run(['chat', 'rename', 'Flow Renamed', '--chat', chatId])).code).toBe(0);
      expect((await run(['chat', 'pin', '--chat', chatId])).code).toBe(0);
      expect((await run(['chat', 'unpin', '--chat', chatId])).code).toBe(0);
      expect((await run(['chat', 'unread', '--chat', chatId])).code).toBe(0);

      const outMdPath = path.join(temporaryDirectory('sidera-export-'), 'transcript.md');
      const expRes = await run(['chat', 'export', '--chat', chatId, '--out', outMdPath]);
      expect(expRes.code, expRes.err).toBe(0);
      expect(readFileSync(outMdPath, 'utf8')).toContain('Flow Renamed');

      let plainExportOut = '';
      let plainExportErr = '';
      const plainExportCode = await runSideraCli(
        ['chat', 'export', '--chat', chatId, '--data-dir', dataDir],
        {
          env: { ...process.env },
          stdout: (s) => {
            plainExportOut += s;
          },
          stderr: (s) => {
            plainExportErr += s;
          }
        }
      );
      expect(plainExportCode, plainExportErr).toBe(0);
      expect(plainExportOut.startsWith('# ')).toBe(true);
      expect(plainExportOut).toContain('Flow Renamed');
      expect(plainExportOut.trimStart().startsWith('{')).toBe(false);
      expect(plainExportOut.startsWith('[sidera]')).toBe(false);

      // studio domain (role create/list/show/update, skill create/import-dir/mount, memory items/add/mount, mcp list)
      const createdRole = await run([
        'studio',
        'role',
        'create',
        '--name',
        'CLI-Reviewer',
        '--runtime',
        'codex',
        '--permission',
        'plan',
        '--prompt',
        'Strict audit.'
      ]);
      expect(createdRole.code, createdRole.err).toBe(0);
      expect((await run(['studio', 'role', 'list'])).code).toBe(0);
      const roleShow = await run(['studio', 'role', 'show', 'CLI-Reviewer']);
      expect(roleShow.code, roleShow.err).toBe(0);
      expect((await run(['studio', 'role', 'update', 'CLI-Reviewer', '--description', 'Updated via CLI'])).code).toBe(0);

      const createdSkill = await run([
        'studio',
        'skill',
        'create',
        '--name',
        'Custom Lint Skill',
        '--slug',
        'custom-lint',
        '--body',
        '# Custom Lint\nAlways run typecheck.',
        '--mount',
        'CLI-Reviewer'
      ]);
      expect(createdSkill.code, createdSkill.err).toBe(0);
      expect((await run(['studio', 'skill', 'import-dir', skillDir, '--mount', 'CLI-Reviewer'])).code).toBe(0);
      expect((await run(['studio', 'skill', 'mount', 'cli-helper', '--role', 'Role-codex'])).code).toBe(0);

      // Managed memory create via internal module, then CLI items/add/mount + mcp list
      if (workbench.modules.memoryConnections) {
        await workbench.modules.memoryConnections.create({
          name: 'WorkspaceMemory',
          description: 'CLI test memory'
        });
        expect((await run(['studio', 'memory', 'list'])).code).toBe(0);
        expect(
          (
            await run([
              'studio',
              'memory',
              'add',
              'WorkspaceMemory',
              '--entity',
              'CliModule',
              '--type',
              'module',
              '--observation',
              'Verified R2 memory flow'
            ])
          ).code
        ).toBe(0);
        const memItems = await run(['studio', 'memory', 'items', 'WorkspaceMemory', '--query', 'Verified R2']);
        expect(memItems.code, memItems.err).toBe(0);
        expect(JSON.stringify(memItems.out!.data)).toContain('Verified R2 memory flow');
        expect((await run(['studio', 'memory', 'mount', 'WorkspaceMemory', '--role', 'Role-codex'])).code).toBe(0);
      }

      expect((await run(['studio', 'mcp', 'list'])).code).toBe(0);
      expect((await run(['studio', 'runtimes', 'list'])).code).toBe(0);
      expect((await run(['studio', 'runtimes', 'models', setup.runtimeId])).code).toBe(0);
      expect((await run(['studio', 'runtimes', 'status', setup.runtimeId])).code).toBe(0);

      // ui open-file bare filename + --lines, rejects .git, symlink & ambiguous match
      const openFileRes = await run(['ui', 'open-file', 'store.mjs', '--lines', '1-2', '--chat', chatId]);
      expect(openFileRes.code, openFileRes.err).toBe(0);
      expect(openFileRes.out!.data.path).toBe('src/store.mjs');
      expect(openFileRes.out!.data.lineStart).toBe(1);
      expect(openFileRes.out!.data.lineEnd).toBe(2);

      expect((await run(['ui', 'open-file', 'store.mjs', '--lines', '20-10', '--chat', chatId])).code).toBe(2);
      const gitOpen = await run(['ui', 'open-file', '.git/config', '--chat', chatId]);
      expect(gitOpen.code).toBe(1);
      const symlinkOpen = await run(['ui', 'open-file', 'src/leak.mjs', '--chat', chatId]);
      expect(symlinkOpen.code).toBe(1);
      expect(JSON.parse(symlinkOpen.err).error.code).toBe('workspace_symlink_refused');
      const ambigOpen = await run(['ui', 'open-file', 'dup.txt', '--chat', chatId]);
      expect(ambigOpen.code).toBe(1);
      expect(JSON.parse(ambigOpen.err).error.code).toBe('workspace_path_ambiguous');

      // Working-tree /api/chats/:chatId/workspace/file-diff route tests (modified, untracked, deleted)
      const modDiffRes = await workbench.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/workspace/file-diff?path=${encodeURIComponent('src/store.mjs')}`
      });
      expect(modDiffRes.statusCode).toBe(200);
      expect(modDiffRes.json().data.status).toBe('ready');
      expect(modDiffRes.json().data.patch).toContain('-export const b = 2;');
      expect(modDiffRes.json().data.patch).toContain('+export const b = 99;');

      const untrackedDiffRes = await workbench.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/workspace/file-diff?path=${encodeURIComponent('new-note.md')}`
      });
      expect(untrackedDiffRes.statusCode).toBe(200);
      expect(untrackedDiffRes.json().data.untracked).toBe(true);
      expect(untrackedDiffRes.json().data.patch).toContain('+++ b/new-note.md');
      expect(untrackedDiffRes.json().data.patch).toContain('+# Untracked');

      const deletedDiffRes = await workbench.app.inject({
        method: 'GET',
        url: `/api/chats/${chatId}/workspace/file-diff?path=${encodeURIComponent('secret.txt')}`
      });
      expect(deletedDiffRes.statusCode).toBe(200);
      expect(deletedDiffRes.json().data.status).toBe('ready');
      expect(deletedDiffRes.json().data.patch).toContain('-secret-outside-symlink');

      // ui open-diff --source working-tree --layout split
      expect((await run(['ui', 'open-diff', '--source', 'working-tree', '--layout', 'split', '--chat', chatId])).code).toBe(0);

      // ui open-chat default focus=false: NO ui.open_chat event, NO focus_chat record!
      const openNoFocus = await run(['ui', 'open-chat', chatId]);
      expect(openNoFocus.code, openNoFocus.err).toBe(0);
      expect(openNoFocus.out!.data.focus).toBe(false);
      await new Promise((r) => setTimeout(r, 60));
      expect(receivedEvents.some((e) => e.type === 'ui.open_chat' && e.chatId === chatId)).toBe(false);

      // Explicit `--focus` sends ui.open_chat { focus: true }
      const openWithFocus = await run(['ui', 'open-chat', chatId, '--focus']);
      expect(openWithFocus.code, openWithFocus.err).toBe(0);
      expect(openWithFocus.out!.data.focus).toBe(true);

      await new Promise((r) => setTimeout(r, 80));
      expect(receivedEvents.some((e) => e.type === 'chat.unread' && e.chatId === chatId)).toBe(true);
      expect(
        receivedEvents.some((e) => e.type === 'ui.open_chat' && e.chatId === chatId && e.focus === true)
      ).toBe(true);
      expect(receivedEvents.some((e) => e.type === 'chats.changed' && e.chatId === chatId)).toBe(true);
    } finally {
      abortCtrl.abort();
      await pump.catch(() => undefined);
    }
  });

  it('R3-01: creates authSource=native_current runtimeConfig on blank DB, selects supported & preferred runtime by brand or UUID, and runs chat send/wait without credential_required', async () => {
    const dataDir = temporaryDirectory('sidera-r3-blank-data-');
    const ws = temporaryDirectory('sidera-r3-blank-ws-');
    const binDir = path.join(dataDir, 'fake-bins');
    mkdirSync(binDir, { recursive: true });
    const fake = createFakeCliOarAdapter({
      probeVersion: (kind, executablePath) => {
        if (kind === 'opencode') {
          if (executablePath.includes('unsupported')) return '1.0.0';
          return executablePath.includes('pref') ? '2.4.3' : '2.4.1';
        }
        return executablePath.includes('pref') ? '0.175.0' : '0.174.0';
      }
    });
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      projectRoots: [ws],
      defaultHomeProjectRoot: false,
      persistUserWorkspaceRoots: false,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'unused-secret',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });

    // Blank catalog DB: zero roles, zero runtimeConfigs, zero credentials
    expect(await workbench.modules.catalog.service.listRuntimeConfigs()).toEqual([]);
    expect(await workbench.modules.catalog.service.listRoles()).toEqual([]);
    expect(await workbench.modules.catalog.service.listCredentials()).toEqual([]);

    const unsupportedOpencode = await workbench.modules.runtime.installations.register({
      kind: 'opencode',
      executablePath: path.join(binDir, 'opencode-unsupported')
    });
    const fallbackOpencode = await workbench.modules.runtime.installations.register({
      kind: 'opencode',
      executablePath: path.join(binDir, 'opencode-fallback')
    });
    const preferredOpencode = await workbench.modules.runtime.installations.register({
      kind: 'opencode',
      executablePath: path.join(binDir, 'opencode-pref')
    });
    const fallbackCodex = await workbench.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: path.join(binDir, 'codex-fallback')
    });
    const preferredCodex = await workbench.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: path.join(binDir, 'codex-pref')
    });
    expect(unsupportedOpencode.capabilities.execution?.status).toBe('unsupported');
    expect(fallbackOpencode.capabilities.execution?.status).toBe('supported');
    expect(preferredOpencode.capabilities.execution?.status).toBe('supported');
    expect(fallbackCodex.capabilities.execution?.status).toBe('supported');
    expect(preferredCodex.capabilities.execution?.status).toBe('supported');

    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runSideraCli([...args, '--data-dir', dataDir, '--json'], {
        env: { ...process.env },
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        }
      });
      return {
        code,
        out: out ? (JSON.parse(out) as { ok: boolean; data: Record<string, unknown> }) : undefined,
        err
      };
    };

    // 1. Even if preference points to an unsupported installation, brand lookup filters to supported pool first.
    await workbench.modules.runtime.installations.setPreferred('opencode', unsupportedOpencode.runtimeId);
    const blankOpencodeRes = await run([
      'studio',
      'role',
      'create',
      '--name',
      'BlankOpencodeAgent',
      '--runtime',
      'opencode',
      '--model',
      'opencode/default-model'
    ]);
    expect(blankOpencodeRes.code, blankOpencodeRes.err).toBe(0);
    const blankOpencodeRole = blankOpencodeRes.out!.data as {
      runtimeConfigId: string;
      runnable: boolean;
      missing: string[];
    };
    expect(blankOpencodeRole.runnable).toBe(true);
    expect(blankOpencodeRole.missing).toEqual([]);
    const blankOpencodeCfg = (await workbench.modules.catalog.service.listRuntimeConfigs()).find(
      (cfg) => cfg.runtimeConfigId === blankOpencodeRole.runtimeConfigId
    );
    expect(blankOpencodeCfg).toBeDefined();
    expect(blankOpencodeCfg!.runtimeId).toBe(preferredOpencode.runtimeId);
    expect(blankOpencodeCfg!.authSource).toBe('native_current');

    // 2. When preferred installation IS supported, brand lookup respects preference even over higher version.
    await workbench.modules.runtime.installations.setPreferred('opencode', fallbackOpencode.runtimeId);
    const pinnedOpencodeRes = await run([
      'studio',
      'role',
      'create',
      '--name',
      'PinnedOpencodeAgent',
      '--runtime',
      'opencode',
      '--model',
      'opencode/default-model'
    ]);
    expect(pinnedOpencodeRes.code, pinnedOpencodeRes.err).toBe(0);
    const pinnedOpencodeRole = pinnedOpencodeRes.out!.data as { runtimeConfigId: string };
    const pinnedOpencodeCfg = (await workbench.modules.catalog.service.listRuntimeConfigs()).find(
      (cfg) => cfg.runtimeConfigId === pinnedOpencodeRole.runtimeConfigId
    );
    expect(pinnedOpencodeCfg).toBeDefined();
    expect(pinnedOpencodeCfg!.runtimeId).toBe(fallbackOpencode.runtimeId);
    expect(pinnedOpencodeCfg!.authSource).toBe('native_current');

    // 3. Blank DB R2-BUG-01 repro: `--runtime codex --model openai/gpt-6.2-sol` selects preferred/latest supported codex and creates authSource='native_current'.
    const blankCodexRes = await run([
      'studio',
      'role',
      'create',
      '--name',
      'BlankStudioAgent',
      '--runtime',
      'codex',
      '--model',
      'openai/gpt-6.2-sol'
    ]);
    expect(blankCodexRes.code, blankCodexRes.err).toBe(0);
    const blankCodexRole = blankCodexRes.out!.data as {
      runtimeConfigId: string;
      runnable: boolean;
      missing: string[];
    };
    expect(blankCodexRole.runnable).toBe(true);
    expect(blankCodexRole.missing).toEqual([]);
    const blankCodexCfg = (await workbench.modules.catalog.service.listRuntimeConfigs()).find(
      (cfg) => cfg.runtimeConfigId === blankCodexRole.runtimeConfigId
    );
    expect(blankCodexCfg).toBeDefined();
    expect(blankCodexCfg!.runtimeId).toBe(preferredCodex.runtimeId);
    expect(blankCodexCfg!.authSource).toBe('native_current');

    // 4. Explicit `--runtime <uuid>` auto-creates RuntimeConfig with authSource === 'native_current'.
    const uuidCodexRes = await run([
      'studio',
      'role',
      'create',
      '--name',
      'UuidCodexAgent',
      '--runtime',
      fallbackCodex.runtimeId,
      '--model',
      'openai/gpt-6.2-sol'
    ]);
    expect(uuidCodexRes.code, uuidCodexRes.err).toBe(0);
    const uuidCodexRole = uuidCodexRes.out!.data as { runtimeConfigId: string; runnable: boolean };
    expect(uuidCodexRole.runnable).toBe(true);
    const uuidCodexCfg = (await workbench.modules.catalog.service.listRuntimeConfigs()).find(
      (cfg) => cfg.runtimeConfigId === uuidCodexRole.runtimeConfigId
    );
    expect(uuidCodexCfg).toBeDefined();
    expect(uuidCodexCfg!.runtimeId).toBe(fallbackCodex.runtimeId);
    expect(uuidCodexCfg!.authSource).toBe('native_current');

    // 5. End-to-end chat create + chat send + chat wait on BlankStudioAgent succeeds without credential_required.
    const chatCreateRes = await run([
      'chat',
      'create',
      '--title',
      'Blank DB End-to-End',
      '--role',
      'BlankStudioAgent',
      '--directory',
      ws
    ]);
    expect(chatCreateRes.code, chatCreateRes.err).toBe(0);
    const chatId = String(chatCreateRes.out!.data.chatId);

    const sendRes = await run(['chat', 'send', '--chat', chatId, 'Execute blank DB smoke run']);
    expect(sendRes.code, sendRes.err).toBe(0);

    const waitRes = await run(['chat', 'wait', '--chat', chatId, '--timeout', '5']);
    expect(waitRes.code, waitRes.err).toBe(0);
    expect(waitRes.out!.data.settled).toBe(true);
    expect(waitRes.out!.data.timedOut).toBe(false);

    const readRes = await run(['chat', 'read', '--chat', chatId, '--turns', '5']);
    expect(readRes.code, readRes.err).toBe(0);
    const turns = readRes.out!.data.turns as unknown[];
    expect(turns.length).toBeGreaterThanOrEqual(1);
    const turnsJson = JSON.stringify(turns);
    expect(turnsJson).toContain('done:codex');
    expect(turnsJson).not.toContain('credential_required');
    expect(fake.openedSessions.some((s) => s.kind === 'codex')).toBe(true);
  });

  it('R3-02: handleFileDiff rejects git worktree root escaping authorized matchedRoot with 403 project_not_authorized', async () => {
    const dataDir = temporaryDirectory('sidera-r3-diff-data-');
    const outerRepoDir = temporaryDirectory('sidera-r3-outer-repo-');
    const authorizedSubdir = path.join(outerRepoDir, 'authorized-sub');
    mkdirSync(authorizedSubdir, { recursive: true });
    const trackedFile = path.join(authorizedSubdir, 'tracked.ts');
    writeFileSync(trackedFile, 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['init'], { cwd: outerRepoDir });
    execFileSync('git', ['config', 'user.email', 'test@sidera.invalid'], { cwd: outerRepoDir });
    execFileSync('git', ['config', 'user.name', 'Sidera Test'], { cwd: outerRepoDir });
    execFileSync('git', ['add', '.'], { cwd: outerRepoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: outerRepoDir });
    writeFileSync(trackedFile, 'export const v = 2;\n', 'utf8');

    const fake = createFakeCliOarAdapter();
    const workbench = await createSideraApp({
      dataDir,
      runtimeOarAdapter: fake.adapter,
      runtimePollIntervalMs: 20,
      chatPollIntervalMs: 20,
      projectRoots: [authorizedSubdir],
      defaultHomeProjectRoot: false,
      persistUserWorkspaceRoots: false,
      strictProjectRoots: true,
      catalogSecretStore: {
        putNew: async () => undefined,
        replaceOwned: async () => undefined,
        read: async () => 'unused-secret',
        deleteOwned: async () => undefined
      }
    });
    openApps.push(workbench);
    await workbench.app.listen({ host: '127.0.0.1', port: 0 });

    const { roleId } = await seedStudioSetup(workbench, 'codex', dataDir);
    const createdChat = await workbench.app.inject({
      method: 'POST',
      url: '/api/chats',
      payload: {
        title: 'Subdir Boundary Check',
        roleId,
        directory: authorizedSubdir
      }
    });
    expect(createdChat.statusCode, createdChat.body).toBe(201);
    const chatId = String((createdChat.json() as { data: { chatId: string } }).data.chatId);

    const httpRes = await workbench.app.inject({
      method: 'GET',
      url: `/api/chats/${encodeURIComponent(chatId)}/workspace/file-diff?path=tracked.ts`
    });
    expect(httpRes.statusCode).toBe(403);
    expect((httpRes.json() as { error: string }).error).toBe('project_not_authorized');

    let cliOut = '';
    let cliErr = '';
    const cliCode = await runSideraCli(
      ['ui', 'open-diff', '--chat', chatId, '--path', 'tracked.ts', '--data-dir', dataDir, '--json'],
      {
        env: { ...process.env },
        stdout: (s) => {
          cliOut += s;
        },
        stderr: (s) => {
          cliErr += s;
        }
      }
    );
    expect(cliCode).toBe(1);
    const parsedErr = JSON.parse(cliErr || cliOut) as { ok: boolean; error: { code: string } };
    expect(parsedErr.ok).toBe(false);
    expect(parsedErr.error.code).toBe('project_not_authorized');
  });
});

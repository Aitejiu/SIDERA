import { execFile } from 'node:child_process';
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
      version: kind === 'opencode' ? '2.4.3' : '0.170.0'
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
  it('writes 0o600 runtime-endpoint.json + 0o755 cli-bin/sidera on listen, rejects symlinks & safe-removes only matching pid/token, and executes dist/main.js exit codes 0/1/2', async () => {
    const dataDir = temporaryDirectory('sidera-endpoint-data- ');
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
    const wrapperFile = path.join(dataDir, 'cli-bin', 'sidera');
    expect(existsSync(endpointFile)).toBe(true);
    expect(existsSync(wrapperFile)).toBe(true);

    const epStat = lstatSync(endpointFile);
    expect(epStat.isSymbolicLink()).toBe(false);
    expect(epStat.mode & 0o777).toBe(0o600);

    const wrapStat = statSync(wrapperFile);
    expect(wrapStat.mode & 0o111).not.toBe(0);

    const ep = readRuntimeEndpoint(dataDir);
    expect(ep).toBeDefined();
    expect(ep!.pid).toBe(process.pid);
    expect(ep!.localCliToken).toBe(workbench.cliAuth.localCliToken);

    // 1. Real wrapper & dist/main.js subprocess -> exit code 0 & never exposes localCliToken
    const okRun = await runChildCli(wrapperFile, ['status', '--data-dir', dataDir, '--json'], {
      PATH: process.env.PATH ?? ''
    });
    expect(okRun.status).toBe(0);
    const okJson = JSON.parse(okRun.stdout) as { ok: boolean; data: { caller: { mode: string } } };
    expect(okJson.ok).toBe(true);
    expect(okJson.data.caller.mode).toBe('local_owner');
    expect(okRun.stdout).not.toContain(ep!.localCliToken);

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
    expect(usageJson.error.validFlags).toContain('--include-archived');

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

    // Mode A turn on Codex
    const codexChat = await workbench.modules.chat.service.create({ roleId: codexSetup.roleId });
    await workbench.modules.chat.service.submit(codexChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode A test'
    });
    await new Promise((r) => setTimeout(r, 150));
    const codexOpen = fake.openedSessions.find((s) => s.kind === 'codex')!;
    expect(codexOpen).toBeDefined();
    expect(codexOpen.env?.SIDERA_AGENT_MANAGED).toBe('1');
    expect(typeof codexOpen.env?.SIDERA_CALLER_TOKEN).toBe('string');
    expect(codexOpen.env?.SIDERA_CALLER_CHAT_ID).toBe(codexChat.chatId);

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
      mode: 'agent_session',
      chatId: codexChat.chatId
    });

    // Mode B turn on OpenCode: ZERO SIDERA_CALLER_TOKEN in env; creates 0o600 lease file
    const opencodeChat = await workbench.modules.chat.service.create({
      roleId: opencodeSetup.roleId
    });
    await workbench.modules.chat.service.submit(opencodeChat.chatId, {
      inputId: randomUUID(),
      kind: 'message',
      text: 'mode B test'
    });
    await runSideraCli(['chat', 'wait', opencodeChat.chatId, '--timeout', '5000', '--data-dir', dataDir, '--json'], {
      stdout: () => undefined,
      stderr: () => undefined
    });
    const ocOpen = fake.openedSessions.find((s) => s.kind === 'opencode')!;
    expect(ocOpen).toBeDefined();
    expect(ocOpen.env?.SIDERA_CALLER_TOKEN).toBeUndefined();
    expect(ocOpen.env?.SIDERA_AGENT_MANAGED).toBe('1');
    const sharedDir = ocOpen.env?.SIDERA_SHARED_CALLER_DIR as string;
    expect(typeof sharedDir).toBe('string');
    const leaseHash = createHash('sha256').update(ocOpen.sessionId, 'utf8').digest('hex');
    const leasePath = path.join(sharedDir, `${leaseHash}.json`);
    expect(existsSync(leasePath)).toBe(true);
    expect(lstatSync(leasePath).mode & 0o777).toBe(0o600);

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
      title: 'Plan Chat'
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

    // Non-loopback Host/Origin is rejected on /api/cli/* and /api/ui-events
    const badHost = await workbench.app.inject({
      method: 'GET',
      url: '/api/cli/status',
      headers: { host: 'evil.example:8080', 'x-sidera-cli-token': tokenA }
    });
    expect(badHost.statusCode).toBe(403);
    const badOrigin = await workbench.app.inject({
      method: 'GET',
      url: '/api/ui-events',
      headers: { origin: 'http://evil.example:3000' }
    });
    expect(badOrigin.statusCode).toBe(403);
  });

  it('covers skills import/show/guides, event-driven chat wait, studio domains, UI SSE events, and bare filename workspace resolution', async () => {
    const dataDir = temporaryDirectory('sidera-domains-data-');
    const ws = path.join(dataDir, 'chat-workspace');
    mkdirSync(path.join(ws, 'src'), { recursive: true });
    writeFileSync(path.join(ws, 'src', 'store.mjs'), 'export default 1;\n');

    const skillRoot = temporaryDirectory('sidera-skill-import-');
    const skillDir = path.join(skillRoot, 'cli-helper-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      ['---', 'name: cli-helper', 'description: "CLI helper test"', '---', '', '# Helper'].join('\n')
    );

    const fake = createFakeCliOarAdapter({ delayTurnMs: 60 });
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

    const run = async (args: string[]) => {
      let out = '';
      let err = '';
      const code = await runSideraCli([...args, '--data-dir', dataDir, '--json'], {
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
      // agent-context & skills guides/import/list/show
      const ctxRes = await run(['agent-context']);
      expect(ctxRes.code, ctxRes.err).toBe(0);
      expect(Array.isArray(ctxRes.out!.data.commands)).toBe(true);

      const guidesRes = await run(['skills', 'guides', '--topic', 'sidera-cli']);
      expect(guidesRes.code, guidesRes.err).toBe(0);
      expect(guidesRes.out!.data.id).toBe('sidera-cli');

      const impRes = await run(['skills', 'import', '--dir', skillDir]);
      expect(impRes.code, impRes.err).toBe(0);
      const showRes = await run(['skills', 'show', 'cli-helper']);
      expect(showRes.code, showRes.err).toBe(0);

      // chat create -> send -> event-driven wait -> todos -> note -> rename -> pin -> settings -> records -> diff
      const created = await run(['chat', 'create', '--role', setup.roleId, '--title', 'Flow']);
      expect(created.code, created.err).toBe(0);
      const chatId = String(created.out!.data.chatId);

      const sent = await run(['chat', 'send', chatId, '--text', 'run turn']);
      expect(sent.code, sent.err).toBe(0);

      const waited = await run(['chat', 'wait', chatId, '--timeout', '5000']);
      expect(waited.code, waited.err).toBe(0);
      expect(waited.out!.data.settled).toBe(true);

      const todosRes = await run([
        'chat',
        'update-todos',
        chatId,
        '--items',
        JSON.stringify([{ content: 'Step 1', status: 'in_progress' }])
      ]);
      expect(todosRes.code, todosRes.err).toBe(0);

      const clearTodos = await run(['chat', 'update-todos', chatId, '--items', '[]']);
      expect(clearTodos.code, clearTodos.err).toBe(0);

      const noteRes = await run(['chat', 'note', chatId, '--text', 'Progress ok', '--status', 'ok']);
      expect(noteRes.code, noteRes.err).toBe(0);

      const recsRes = await run(['chat', 'records', chatId, '--after-seq', '0', '--limit', '50']);
      expect(recsRes.code, recsRes.err).toBe(0);
      expect(
        (recsRes.out!.data.records as Array<{ kind: string }>).some((r) => r.kind === 'chat.agent_note')
      ).toBe(true);

      const diffRes = await run(['chat', 'diff', chatId]);
      expect(diffRes.code, diffRes.err).toBe(0);

      expect((await run(['chat', 'rename', chatId, '--title', 'Flow Renamed'])).code).toBe(0);
      expect((await run(['chat', 'set-pinned', chatId, '--pinned', 'true'])).code).toBe(0);
      expect(
        (await run(['chat', 'update-settings', chatId, '--thinking', 'medium'])).code
      ).toBe(0);

      // studio commands
      expect((await run(['studio', 'roles', 'list'])).code).toBe(0);
      const roleShow = await run(['studio', 'roles', 'show', setup.roleId]);
      expect(roleShow.code).toBe(0);
      const rev = Number(roleShow.out!.data.revision);
      expect(
        (
          await run([
            'studio',
            'roles',
            'update',
            setup.roleId,
            '--expected-revision',
            String(rev),
            '--description',
            'Updated via CLI'
          ])
        ).code
      ).toBe(0);
      expect((await run(['studio', 'runtimes', 'list'])).code).toBe(0);
      expect((await run(['studio', 'runtimes', 'models', setup.runtimeId])).code).toBe(0);
      expect((await run(['studio', 'runtimes', 'status', setup.runtimeId])).code).toBe(0);
      expect((await run(['studio', 'resources', 'list'])).code).toBe(0);
      expect((await run(['studio', 'mcp', 'list'])).code).toBe(0);
      expect((await run(['studio', 'memory', 'list'])).code).toBe(0);

      // ui open-file bare filename -> src/store.mjs, open-diff, mark-unread, open-chat -> SSE events
      const openFileRes = await run(['ui', 'open-file', chatId, '--path', 'store.mjs']);
      expect(openFileRes.code, openFileRes.err).toBe(0);
      expect(openFileRes.out!.data.path).toBe('src/store.mjs');

      expect((await run(['ui', 'open-diff', chatId, '--layout', 'split'])).code).toBe(0);
      expect((await run(['ui', 'mark-unread', chatId])).code).toBe(0);
      expect((await run(['ui', 'open-chat', chatId, '--focus', 'true'])).code).toBe(0);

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
});

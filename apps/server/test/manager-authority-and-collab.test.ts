import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  CATALOG_SCHEMA_VERSION,
  catalogMigrations,
  createCatalogModule,
  LocalOwnerResourceAuthorizer,
  LocalOwnerSecretAuthorizer,
  type CatalogDatabase,
  type SecretStore
} from '@sidera/catalog';
import {
  buildTitleSummaryContext,
  deriveAutoChatTitle,
  deriveMultiTurnFallbackTitle,
  type ChatRecord
} from '@sidera/chat';
import type { OarRuntimeAdapter } from '@sidera/runtime';

import { createSideraApp, type SideraApp } from '../src/app.js';
import { CliAuthManager } from '../src/cli/auth.js';
import {
  DISPATCH_STALL_THRESHOLD_MS,
  DispatchCoordinator,
  SERVER_CLI_MIGRATIONS
} from '../src/cli/dispatch-coordinator.js';
import { runSideraCli } from '../src/cli/runner.js';
import { UiEventBus } from '../src/cli/ui-events.js';
import { openDatabase } from '../src/storage/database.js';

const openApps: SideraApp[] = [];
const tempDirs: string[] = [];

function tempDir(prefix = 'sidera-b3-'): string {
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

class NullSecretStore implements SecretStore {
  async putNew(): Promise<void> {}
  async replaceOwned(): Promise<void> {}
  async read(): Promise<string> {
    throw new Error('not stored');
  }
  async deleteOwned(): Promise<void> {}
}

function initGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, 'README.md'), '# B3 Repo\n', 'utf8');
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'dev@sidera.invalid'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Sidera Dev'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  return realpathSync(repoDir);
}

function countGitWorktrees(repoDir: string): number {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repoDir,
    encoding: 'utf8'
  });
  return out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .length;
}

type PromptDecision =
  | { readonly kind: 'completed'; readonly reply: string }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'rejected'; readonly reason: string };

interface CapturedPrompt {
  readonly input: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function createControllableOarAdapter(options: {
  readonly onPrompt: (input: string, env: Readonly<Record<string, string | undefined>>) => PromptDecision;
  readonly rejectSessionOpen?: (env: Readonly<Record<string, string | undefined>>) => string | undefined;
}): { readonly adapter: OarRuntimeAdapter; readonly prompts: CapturedPrompt[] } {
  const prompts: CapturedPrompt[] = [];
  const adapter: OarRuntimeAdapter = {
    probeInstallation: async (_kind, executablePath) => ({
      kind: 'available',
      via: 'executable',
      command: executablePath,
      version: '0.175.0'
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
      { id: 'codex', name: 'Codex', configured: true, source: 'synthetic' }
    ] as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: 'default-model', displayName: 'Default Model' }]
    }),
    accountUsage: async () => undefined,
    openSession: async (_kind, _installation, sessionOptions) => {
      const env = (sessionOptions as { readonly env?: Record<string, string | undefined> }).env ?? {};
      const rejectMsg = options.rejectSessionOpen?.(env);
      if (rejectMsg !== undefined) {
        throw new Error(rejectMsg);
      }
      const sessionId = sessionOptions.resume ?? randomUUID();
      const listeners = new Set<(event: Record<string, unknown>) => void>();
      let seq = 0;
      const emit = (event: Record<string, unknown>) => {
        seq += 1;
        for (const listener of listeners) {
          listener({ seq, timestamp: Date.now(), sessionId, agentPath: [], ...event });
        }
      };
      return {
        id: sessionId,
        capabilities: { images: true, steer: true },
        records: () => [],
        status: () => ({ value: { kind: 'idle' } }),
        model: () => ({ value: 'default-model' }),
        effort: () => ({ value: undefined }),
        usage: () => ({ value: {} }),
        events(listener: (event: Record<string, unknown>) => void) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async prompt(input: string, promptOpts?: { inputId?: string }) {
          prompts.push({ input, env });
          const inputId = promptOpts?.inputId ?? randomUUID();
          const decision = options.onPrompt(input, env);
          if (decision.kind === 'rejected') {
            return { kind: 'rejected', code: 'runtime_refused', message: decision.reason, requestId: randomUUID() };
          }
          queueMicrotask(() => {
            emit({ kind: 'turn_active', inputIds: [inputId] });
            if (decision.kind === 'completed') {
              emit({ kind: 'text_delta', text: decision.reply });
              emit({ kind: 'turn_ended', outcome: { kind: 'completed' }, inputIds: [inputId] });
            } else {
              emit({
                kind: 'turn_ended',
                outcome: { kind: 'failed', reason: decision.message, message: decision.message },
                inputIds: [inputId]
              });
            }
          });
          return { kind: 'accepted', seq: seq + 1, requestId: randomUUID() };
        },
        async abort() {
          return { kind: 'aborted' as const };
        },
        async setModel() {},
        async setEffort() {},
        async compact() {
          return { kind: 'compacted' as const };
        },
        async close() {}
      } as never;
    }
  };
  return { adapter, prompts };
}

async function runCli(
  argv: readonly string[],
  dataDir: string,
  env?: NodeJS.ProcessEnv
): Promise<{
  readonly code: number;
  readonly data?: any;
  readonly error?: { readonly code: string; readonly message: string; readonly httpStatus?: number };
  readonly rawStdout: string;
  readonly rawStderr: string;
}> {
  let stdout = '';
  let stderr = '';
  const code = await runSideraCli([...argv, '--data-dir', dataDir, '--json'], {
    env: env ?? { ...process.env },
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    }
  });
  const parsed = (() => {
    const text = (code === 0 ? stdout : stderr).trim();
    if (!text.startsWith('{')) return undefined;
    try {
      return JSON.parse(text) as { ok: boolean; data?: any; error?: any };
    } catch {
      return undefined;
    }
  })();
  return {
    code,
    data: parsed?.data,
    error: parsed?.error,
    rawStdout: stdout,
    rawStderr: stderr
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

function makeAgentEnv(
  sidera: SideraApp,
  chatId: string,
  roleId: string,
  workspaceDirectory: string,
  orchestrationDepth = 0,
  parentChatId?: string
): NodeJS.ProcessEnv {
  const token = sidera.cliAuth.mintAgentSessionToken({
    chatId,
    roleId,
    workspaceDirectory,
    orchestrationDepth,
    ...(parentChatId === undefined ? {} : { parentChatId })
  });
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? os.tmpdir(),
    SIDERA_AGENT_MANAGED: '1',
    SIDERA_URL: sidera.cliAuth.baseUrl,
    SIDERA_CALLER_TOKEN: token,
    SIDERA_CHAT_ID: chatId
  };
}

describe('B3 Manager Full Authority & Collab', () => {
  it('migrates catalog v6 -> v7 cleanly, persists studioAuthority across revisions, and supports archive/unarchive', async () => {
    expect(CATALOG_SCHEMA_VERSION).toBe(7);
    const db = new Database(':memory:');
    try {
      for (const migration of catalogMigrations.filter((m) => m.id !== '0007-role-studio-authority')) {
        for (const stmt of migration.statements) db.exec(stmt);
      }
      const legacyId = '11111111-1111-4111-8111-111111111111';
      const now = '2026-12-15T00:00:00.000Z';
      db.prepare(
        'INSERT INTO catalog_roles (role_id, current_revision, archived, created_at, updated_at) VALUES (?, 1, 0, ?, ?)'
      ).run(legacyId, now, now);
      db.prepare(
        `INSERT INTO catalog_role_revisions
         (role_id, revision, name, description, instructions, resources_json, created_at)
         VALUES (?, 1, 'Legacy', '', '', '[]', ?)`
      ).run(legacyId, now);

      const m7 = catalogMigrations.find((m) => m.id === '0007-role-studio-authority')!;
      for (const stmt of m7.statements) db.exec(stmt);

      const mod = createCatalogModule({
        database: db as unknown as CatalogDatabase,
        secretStore: new NullSecretStore(),
        authorizer: new LocalOwnerSecretAuthorizer(),
        resourceAuthorizer: new LocalOwnerResourceAuthorizer()
      });

      const legacy = await mod.service.getRole({ roleId: legacyId });
      expect(legacy.studioAuthority).toBe(false);

      const promoted = await mod.service.updateRole(legacyId, 1, { studioAuthority: true });
      expect(promoted.studioAuthority).toBe(true);

      // Historical revision preserves false
      const rev1 = await mod.service.getRole({ roleId: legacyId, revision: 1 });
      expect(rev1.studioAuthority).toBe(false);

      // Omitting studioAuthority on update preserves true
      const renamed = await mod.service.updateRole(legacyId, 2, { name: 'Legacy Renamed' });
      expect(renamed.studioAuthority).toBe(true);

      // Reject non-boolean
      await expect(
        mod.service.updateRole(legacyId, 3, { studioAuthority: 'yes' as never })
      ).rejects.toMatchObject({ code: 'invalid_request' });

      const archived = await mod.service.archiveRole(legacyId, 3);
      expect(archived.archived).toBe(true);
      await expect(mod.service.unarchiveRole!(legacyId, 2)).rejects.toMatchObject({
        code: 'revision_conflict'
      });
      const restored = await mod.service.unarchiveRole!(legacyId, 3);
      expect(restored.archived).toBe(false);
    } finally {
      db.close();
    }
  });

  it('enforces studioAuthority fence (plan, depth, managerRoleId) and exposes full CLI parity for roles, skills, host-import, and MCP', async () => {
    const dataDir = tempDir('sidera-b3-auth-');
    const repoA = initGitRepo(path.join(tempDir('sidera-b3-repoA-'), 'repo-a'));
    const repoB = initGitRepo(path.join(tempDir('sidera-b3-repoB-'), 'repo-b'));
    const hostSkillsRoot = tempDir('sidera-b3-host-skills-');
    const hostSkillDir = path.join(hostSkillsRoot, 'release-check');
    mkdirSync(hostSkillDir, { recursive: true });
    writeFileSync(
      path.join(hostSkillDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: "Run release checklist"\n---\n\nAlways verify changelog.\n',
      'utf8'
    );

    const fakeBin = path.join(tempDir('sidera-b3-bin-'), 'codex');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const { adapter } = createControllableOarAdapter({
      onPrompt: () => ({ kind: 'completed', reply: 'ok' })
    });

    const sidera = await createSideraApp({
      dataDir,
      runtimeOarAdapter: adapter,
      chatTitleSummarizer: null,
      projectRoots: [repoA, repoB],
      strictProjectRoots: true,
      hostSkillDirectories: [{ source: 'test-host', path: hostSkillsRoot }]
    });
    openApps.push(sidera);
    await sidera.app.listen({ host: '127.0.0.1', port: 0 });

    const inst = await sidera.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: fakeBin
    });
    const rc = await sidera.modules.catalog.service.createRuntimeConfig({
      name: 'Codex RC',
      runtimeId: inst.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'codex', modelId: 'default-model' }
    });

    // Expose studioAuthority via HTTP POST/PATCH /api/roles
    const createHttp = await sidera.app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: {
        name: 'TopManager',
        runtimeConfigId: rc.runtimeConfigId,
        permissionMode: 'full-access',
        studioAuthority: true
      }
    });
    expect(createHttp.statusCode).toBe(201);
    const managerRole = createHttp.json().data;
    expect(managerRole.studioAuthority).toBe(true);

    const patchHttp = await sidera.app.inject({
      method: 'PATCH',
      url: `/api/roles/${managerRole.roleId}`,
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      payload: { expectedRevision: 1, description: 'Orchestrator' }
    });
    expect(patchHttp.statusCode).toBe(200);
    expect(patchHttp.json().data.studioAuthority).toBe(true);

    const workerRole = await sidera.modules.catalog.service.createRole({
      name: 'PlainWorker',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'full-access'
    });
    expect(workerRole.studioAuthority).toBe(false);

    const boundManagerRole = await sidera.modules.catalog.service.createRole({
      name: 'BoundSpaceManager',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'full-access',
      studioAuthority: false
    });

    // Seed an MCP resource for mount/unmount checks
    const mcpCreated = await sidera.modules.catalog.service.createResource({
      kind: 'mcp',
      name: 'docs-mcp',
      description: 'Docs server',
      ownership: { kind: 'shared' },
      configuration: {}
    });
    const mcpSaved = await sidera.modules.catalog.service.saveResourcePackage(
      mcpCreated.resourceId,
      mcpCreated.revision,
      { actor: 'local-owner', action: 'manage' },
      {
        format: 'sidera-mcp-v1',
        transport: 'stdio',
        enabled: true,
        command: ['node', '-e', 'process.exit(0)']
      } as never
    );

    const managerChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoA,
      title: 'Manager Session'
    });
    const managerPlanChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoA,
      title: 'Manager Plan Session',
      permissionMode: 'plan'
    });
    const managerChildChat = await sidera.modules.chat.service.create({
      roleId: managerRole.roleId,
      directory: repoA,
      title: 'Manager Child Worker',
      parentChatId: managerChat.chatId
    });
    const workerChat = await sidera.modules.chat.service.create({
      roleId: workerRole.roleId,
      directory: repoA,
      title: 'Worker Session'
    });
    const boundChatA = await sidera.modules.chat.service.create({
      roleId: boundManagerRole.roleId,
      directory: repoA,
      title: 'Bound A'
    });
    const boundChatB = await sidera.modules.chat.service.create({
      roleId: boundManagerRole.roleId,
      directory: repoB,
      title: 'Bound B'
    });

    const mgrEnv = makeAgentEnv(sidera, managerChat.chatId, managerRole.roleId, repoA, 0);
    const mgrPlanEnv = makeAgentEnv(sidera, managerPlanChat.chatId, managerRole.roleId, repoA, 0);
    const mgrChildEnv = makeAgentEnv(
      sidera,
      managerChildChat.chatId,
      managerRole.roleId,
      repoA,
      1,
      managerChat.chatId
    );
    const workerEnv = makeAgentEnv(sidera, workerChat.chatId, workerRole.roleId, repoA, 0);
    const boundEnvA = makeAgentEnv(sidera, boundChatA.chatId, boundManagerRole.roleId, repoA, 0);
    const boundEnvB = makeAgentEnv(sidera, boundChatB.chatId, boundManagerRole.roleId, repoB, 0);

    // 1. Plain worker blocked on all studio role/skill/mcp mutations (403 studio_authority_required)
    for (const cmd of [
      ['studio', 'role', 'create', '--name', 'ForbiddenRole'],
      ['studio', 'role', 'update', workerRole.roleId, '--description', 'nope'],
      ['studio', 'role', 'archive', workerRole.roleId],
      ['studio', 'role', 'unarchive', workerRole.roleId],
      ['studio', 'skill', 'create', '--name', 'Bad', '--body', '# x'],
      ['studio', 'skill', 'import-host', '--keys', 'fake-key'],
      ['studio', 'mcp', 'mount', mcpSaved.resourceId, '--role', workerRole.roleId],
      ['studio', 'mcp', 'unmount', mcpSaved.resourceId, '--role', workerRole.roleId]
    ]) {
      const res = await runCli(cmd, dataDir, workerEnv);
      expect(res.code, cmd.join(' ')).toBe(1);
      expect(res.error?.code, cmd.join(' ')).toBe('studio_authority_required');
      expect(res.error?.httpStatus, cmd.join(' ')).toBe(403);
    }

    // Plain worker still allowed read-only studio commands (including discover-host)
    expect((await runCli(['studio', 'role', 'list'], dataDir, workerEnv)).code).toBe(0);
    expect((await runCli(['studio', 'skill', 'discover-host'], dataDir, workerEnv)).code).toBe(0);

    // agent-context reflects studioAuthority accurately
    const workerCtx = await runCli(['agent-context'], dataDir, workerEnv);
    expect(workerCtx.data.caller.studioAuthority).toBe(false);
    expect(
      (workerCtx.data.commands as Array<{ path: string; allowed: boolean }>).find(
        (c) => c.path === 'studio role create'
      )?.allowed
    ).toBe(false);
    expect(
      (workerCtx.data.commands as Array<{ path: string; allowed: boolean }>).find(
        (c) => c.path === 'studio memory mount'
      )?.allowed
    ).toBe(false);

    // 2. Plan mode blocks even a studioAuthority role with cli_plan_mode_readonly
    const planDenied = await runCli(['studio', 'role', 'create', '--name', 'PlanBlocked'], dataDir, mgrPlanEnv);
    expect(planDenied.code).toBe(1);
    expect(planDenied.error?.code).toBe('cli_plan_mode_readonly');

    // 3. Depth >= 1 child blocks even a studioAuthority role with cli_orchestration_depth_exceeded
    const depthDenied = await runCli(['studio', 'role', 'create', '--name', 'ChildBlocked'], dataDir, mgrChildEnv);
    expect(depthDenied.code).toBe(1);
    expect(depthDenied.error?.code).toBe('cli_orchestration_depth_exceeded');

    // 4. Authorized Manager exercises full CLI parity
    const mgrStatus = await runCli(['status'], dataDir, mgrEnv);
    expect(mgrStatus.data.caller.studioAuthority).toBe(true);

    // Create from preset without explicit --name -> defaults to preset name & studioAuthority
    const presetMgr = await runCli(
      ['studio', 'role', 'create', '--preset', 'manager', '--runtime', 'codex', '--model', 'codex/default-model'],
      dataDir,
      mgrEnv
    );
    expect(presetMgr.code, presetMgr.rawStderr).toBe(0);
    expect(presetMgr.data.name).toBe('项目总管');
    expect(presetMgr.data.avatar).toBe('pixel:manager');
    expect(presetMgr.data.studioAuthority).toBe(true);

    // Create with preset + overrides (--avatar, --studio-authority false)
    const presetRev = await runCli(
      [
        'studio',
        'role',
        'create',
        '--name',
        'SecReviewer',
        '--preset',
        'reviewer',
        '--avatar',
        'pixel:security',
        '--studio-authority',
        'false',
        '--runtime',
        'codex',
        '--model',
        'codex/default-model'
      ],
      dataDir,
      mgrEnv
    );
    expect(presetRev.code, presetRev.rawStderr).toBe(0);
    expect(presetRev.data.permissionMode).toBe('plan');
    expect(presetRev.data.avatar).toBe('pixel:security');
    expect(presetRev.data.studioAuthority).toBe(false);

    // Update avatar, studioAuthority, preset
    const updRev = await runCli(
      [
        'studio',
        'role',
        'update',
        'SecReviewer',
        '--avatar',
        'emoji:⚡:blue',
        '--studio-authority',
        'true',
        '--preset',
        'coder'
      ],
      dataDir,
      mgrEnv
    );
    expect(updRev.code, updRev.rawStderr).toBe(0);
    expect(updRev.data.name).toBe('SecReviewer');
    expect(updRev.data.avatar).toBe('emoji:⚡:blue');
    expect(updRev.data.studioAuthority).toBe(true);
    expect(updRev.data.permissionMode).toBe('full-access');

    // Archive & unarchive
    const archRes = await runCli(['studio', 'role', 'archive', 'SecReviewer'], dataDir, mgrEnv);
    expect(archRes.code, archRes.rawStderr).toBe(0);
    expect(archRes.data.archived).toBe(true);

    const unarchRes = await runCli(['studio', 'role', 'unarchive', 'SecReviewer'], dataDir, mgrEnv);
    expect(unarchRes.code, unarchRes.rawStderr).toBe(0);
    expect(unarchRes.data.archived).toBe(false);

    // Discover & import host skill + mount + unmount (idempotent)
    const discovered = await runCli(['studio', 'skill', 'discover-host'], dataDir, mgrEnv);
    expect(discovered.code, discovered.rawStderr).toBe(0);
    const skillEntry = (discovered.data as Array<{ key: string; skillSlug: string }>).find(
      (s) => s.skillSlug === 'release-check'
    );
    expect(skillEntry).toBeDefined();

    const imported = await runCli(
      ['studio', 'skill', 'import-host', '--keys', skillEntry!.key, '--mount', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(imported.code, imported.rawStderr).toBe(0);
    expect(imported.data.counts.created).toBe(1);
    const importedSkillId = imported.data.imported[0].resourceId as string;

    const afterImportRole = await runCli(['studio', 'role', 'show', 'SecReviewer'], dataDir, mgrEnv);
    expect(
      (afterImportRole.data.resources as Array<{ resourceId: string }>).some(
        (r) => r.resourceId === importedSkillId
      )
    ).toBe(true);

    const unmountSkill = await runCli(
      ['studio', 'skill', 'unmount', 'release-check', '--role', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(unmountSkill.code, unmountSkill.rawStderr).toBe(0);
    expect(unmountSkill.data.removed).toBe(true);
    expect(
      (unmountSkill.data.role.resources as Array<{ resourceId: string }>).some(
        (r) => r.resourceId === importedSkillId
      )
    ).toBe(false);

    const unmountSkillAgain = await runCli(
      ['studio', 'skill', 'unmount', 'release-check', '--role', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(unmountSkillAgain.code).toBe(0);
    expect(unmountSkillAgain.data.removed).toBe(false);

    // MCP mount & unmount
    const mountMcp = await runCli(
      ['studio', 'mcp', 'mount', 'docs-mcp', '--role', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(mountMcp.code, mountMcp.rawStderr).toBe(0);
    expect(
      (mountMcp.data.role.resources as Array<{ resourceId: string }>).some(
        (r) => r.resourceId === mcpSaved.resourceId
      )
    ).toBe(true);

    const unmountMcp = await runCli(
      ['studio', 'mcp', 'unmount', 'docs-mcp', '--role', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(unmountMcp.code, unmountMcp.rawStderr).toBe(0);
    expect(unmountMcp.data.removed).toBe(true);
    expect(
      (unmountMcp.data.role.resources as Array<{ resourceId: string }>).some(
        (r) => r.resourceId === mcpSaved.resourceId
      )
    ).toBe(false);

    // 5. R2-02: studio memory mount fence (HTTP + CLI) for unprivileged top-level & depth >= 1 callers
    expect(sidera.modules.memoryConnections).toBeDefined();
    await sidera.modules.memoryConnections!.create({
      name: 'WorkspaceMemory',
      description: 'R2 memory fence test'
    });

    const memMountWorkerCli = await runCli(
      ['studio', 'memory', 'mount', 'WorkspaceMemory', '--role', workerRole.roleId],
      dataDir,
      workerEnv
    );
    expect(memMountWorkerCli.code).toBe(1);
    expect(memMountWorkerCli.error?.code).toBe('studio_authority_required');
    expect(memMountWorkerCli.error?.httpStatus).toBe(403);

    const memMountWorkerHttp = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/studio/memory/mount',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': workerEnv.SIDERA_CALLER_TOKEN!
      },
      payload: { memory: 'WorkspaceMemory', role: workerRole.roleId }
    });
    expect(memMountWorkerHttp.statusCode).toBe(403);
    expect(memMountWorkerHttp.json().error.code).toBe('studio_authority_required');

    const memMountChildCli = await runCli(
      ['studio', 'memory', 'mount', 'WorkspaceMemory', '--role', workerRole.roleId],
      dataDir,
      mgrChildEnv
    );
    expect(memMountChildCli.code).toBe(1);
    expect(memMountChildCli.error?.code).toBe('cli_orchestration_depth_exceeded');
    expect(memMountChildCli.error?.httpStatus).toBe(403);

    const memMountChildHttp = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/studio/memory/mount',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': mgrChildEnv.SIDERA_CALLER_TOKEN!
      },
      payload: { memory: 'WorkspaceMemory', role: workerRole.roleId }
    });
    expect(memMountChildHttp.statusCode).toBe(403);
    expect(memMountChildHttp.json().error.code).toBe('cli_orchestration_depth_exceeded');

    const memMountMgr = await runCli(
      ['studio', 'memory', 'mount', 'WorkspaceMemory', '--role', 'SecReviewer'],
      dataDir,
      mgrEnv
    );
    expect(memMountMgr.code, memMountMgr.rawStderr).toBe(0);

    // 6. R2-02: No self-escalation via task conventions --manager-role or pre-bound space.managerRoleId
    const selfBindDenied = await runCli(
      ['task', 'conventions', '--project', repoA, '--manager-role', workerRole.roleId],
      dataDir,
      workerEnv
    );
    expect(selfBindDenied.code).toBe(1);
    expect(selfBindDenied.error?.code).toBe('studio_authority_required');
    expect(selfBindDenied.error?.httpStatus).toBe(403);

    const childBindDenied = await runCli(
      ['task', 'conventions', '--project', repoA, '--manager-role', managerRole.roleId],
      dataDir,
      mgrChildEnv
    );
    expect(childBindDenied.code).toBe(1);
    expect(childBindDenied.error?.code).toBe('studio_authority_required');
    expect(childBindDenied.error?.httpStatus).toBe(403);

    // Even when local_owner pre-binds space.managerRoleId to an unprivileged role,
    // studioAuthority remains false and cannot self-escalate or mutate Studio resources.
    const bindRes = await runCli(
      ['task', 'conventions', '--project', repoA, '--manager-role', boundManagerRole.roleId],
      dataDir
    );
    expect(bindRes.code, bindRes.rawStderr).toBe(0);

    const boundStatus = await runCli(['status'], dataDir, boundEnvA);
    expect(boundStatus.code, boundStatus.rawStderr).toBe(0);
    expect(boundStatus.data.caller.studioAuthority).toBe(false);

    const selfEscalate = await runCli(
      ['studio', 'role', 'update', 'current', '--studio-authority', 'true'],
      dataDir,
      boundEnvA
    );
    expect(selfEscalate.code).toBe(1);
    expect(selfEscalate.error?.code).toBe('studio_authority_required');
    expect(selfEscalate.error?.httpStatus).toBe(403);

    const deniedInA = await runCli(
      ['studio', 'role', 'create', '--name', 'DeniedInRepoA'],
      dataDir,
      boundEnvA
    );
    expect(deniedInA.code).toBe(1);
    expect(deniedInA.error?.code).toBe('studio_authority_required');

    const deniedInB = await runCli(
      ['studio', 'role', 'create', '--name', 'DeniedInRepoB'],
      dataDir,
      boundEnvB
    );
    expect(deniedInB.code).toBe(1);
    expect(deniedInB.error?.code).toBe('studio_authority_required');

    // Authorized Manager CAN still bind manager-role via CLI
    const mgrBindRes = await runCli(
      ['task', 'conventions', '--project', repoA, '--manager-role', managerRole.roleId],
      dataDir,
      mgrEnv
    );
    expect(mgrBindRes.code, mgrBindRes.rawStderr).toBe(0);

    // 7. R2-02: Archived role session with studioAuthority=true loses authority and cannot unarchive itself
    const archivedMgrRole = await sidera.modules.catalog.service.createRole({
      name: 'ArchivedManager',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'full-access',
      studioAuthority: true
    });
    const archivedMgrChat = await sidera.modules.chat.service.create({
      roleId: archivedMgrRole.roleId,
      directory: repoA,
      title: 'Archived Manager Session'
    });
    const archivedMgrEnv = makeAgentEnv(
      sidera,
      archivedMgrChat.chatId,
      archivedMgrRole.roleId,
      repoA,
      0
    );
    await sidera.modules.catalog.service.archiveRole(
      archivedMgrRole.roleId,
      archivedMgrRole.revision
    );

    const archivedStatus = await runCli(['status'], dataDir, archivedMgrEnv);
    expect(archivedStatus.code, archivedStatus.rawStderr).toBe(0);
    expect(archivedStatus.data.caller.studioAuthority).toBe(false);

    const selfUnarchiveHttp = await sidera.app.inject({
      method: 'POST',
      url: '/api/cli/studio/roles/current/unarchive',
      headers: {
        host: '127.0.0.1',
        'content-type': 'application/json',
        'x-sidera-cli-token': archivedMgrEnv.SIDERA_CALLER_TOKEN!
      },
      payload: {}
    });
    expect(selfUnarchiveHttp.statusCode).toBe(403);
    expect(selfUnarchiveHttp.json().error.code).toBe('studio_authority_required');

    const selfUnarchiveCli = await runCli(
      ['studio', 'role', 'unarchive', 'current'],
      dataDir,
      archivedMgrEnv
    );
    expect(selfUnarchiveCli.code).toBe(1);
    expect(selfUnarchiveCli.error?.code).toBe('studio_authority_required');
  });

  it('auto-settles plan read-only workers on succeeded exit, preserves escalation on failed/rejected, enforces pre-dispatch readiness gate without orphan worktrees, and injects host declaration', async () => {
    const dataDir = tempDir('sidera-b3-dispatch-');
    const repoDir = initGitRepo(path.join(tempDir('sidera-b3-drepo-'), 'repo'));
    const fakeBin = path.join(tempDir('sidera-b3-dbin-'), 'codex');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const { adapter, prompts } = createControllableOarAdapter({
      onPrompt: (input) => {
        if (input.includes('MODE:FAIL_PLAN')) {
          return { kind: 'failed', message: 'sandbox crash' };
        }
        if (input.includes('MODE:REJECT_PLAN')) {
          return { kind: 'rejected', reason: 'oar_session_open_failed' };
        }
        if (input.includes('MODE:PASS_PLAN')) {
          return { kind: 'completed', reply: 'Review PASS: all contracts verified.\nNo blockers found.' };
        }
        if (input.includes('MODE:SILENT_FULL')) {
          return { kind: 'completed', reply: 'Finished without calling done.' };
        }
        return { kind: 'completed', reply: 'Coordinator ack' };
      }
    });

    const sidera = await createSideraApp({
      dataDir,
      runtimeOarAdapter: adapter,
      chatTitleSummarizer: null,
      dispatchQuietWindowMs: 40,
      projectRoots: [path.dirname(repoDir)],
      strictProjectRoots: true
    });
    openApps.push(sidera);
    await sidera.app.listen({ host: '127.0.0.1', port: 0 });

    const inst = await sidera.modules.runtime.installations.register({
      kind: 'codex',
      executablePath: fakeBin
    });
    const rc = await sidera.modules.catalog.service.createRuntimeConfig({
      name: 'Codex RC',
      runtimeId: inst.runtimeId,
      authSource: 'native_current',
      model: { providerId: 'codex', modelId: 'default-model' }
    });

    const coordRole = await sidera.modules.catalog.service.createRole({
      name: 'Manager',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'full-access',
      studioAuthority: true
    });
    const planRole = await sidera.modules.catalog.service.createRole({
      name: 'PlanReviewer',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'plan'
    });
    const unconfiguredRole = await sidera.modules.catalog.service.createRole({
      name: 'NoRuntimeRole'
    });
    const archivedRole = await sidera.modules.catalog.service.createRole({
      name: 'ArchivedWorker',
      runtimeConfigId: rc.runtimeConfigId,
      permissionMode: 'full-access'
    });
    await sidera.modules.catalog.service.archiveRole(archivedRole.roleId, archivedRole.revision);

    const coordChat = await sidera.modules.chat.service.create({
      roleId: coordRole.roleId,
      directory: repoDir,
      title: 'Coordinator'
    });
    const coordEnv = makeAgentEnv(sidera, coordChat.chatId, coordRole.roleId, repoDir, 0);

    // 1. Pre-dispatch readiness gate rejects unconfigured and archived roles BEFORE creating worktrees
    const beforeCount = countGitWorktrees(repoDir);
    const badUnconfigured = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Should Fail',
        '--role',
        unconfiguredRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/no-rt',
        '--spec',
        'hi'
      ],
      dataDir,
      coordEnv
    );
    expect(badUnconfigured.code).toBe(1);
    expect(badUnconfigured.error?.code).toBe('role_runtime_not_ready');
    expect(badUnconfigured.error?.httpStatus).toBe(409);
    expect(countGitWorktrees(repoDir)).toBe(beforeCount);

    const badArchived = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Archived Fail',
        '--role',
        archivedRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/archived',
        '--spec',
        'hi'
      ],
      dataDir,
      coordEnv
    );
    expect(badArchived.code).toBe(1);
    expect(badArchived.error?.code).toBe('role_runtime_not_ready');
    expect(countGitWorktrees(repoDir)).toBe(beforeCount);

    // 2. Plan read-only worker exits succeeded without calling `dispatch done` -> auto-settles cleanly
    const startPlanPass = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'ReadOnly Audit',
        '--role',
        planRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/plan-pass',
        '--spec',
        'MODE:PASS_PLAN'
      ],
      dataDir,
      coordEnv
    );
    expect(startPlanPass.code, startPlanPass.rawStderr).toBe(0);
    const dspPass = String(startPlanPass.data.dispatchId);
    const workerPassChatId = String(startPlanPass.data.workerChatId);

    // Verify Host Declaration in Worker Preamble
    await waitFor(() => prompts.some((p) => p.input.includes('MODE:PASS_PLAN')));
    const workerPrompt = prompts.find((p) => p.input.includes('MODE:PASS_PLAN'))!;
    expect(workerPrompt.input).toContain(
      '- Orchestration Host: SIDERA built-in multi-agent runtime. Use "$SIDERA_CLI" exclusively for task/worktree/dispatch callbacks (ignore external Herdr/hc scripts in repo docs).'
    );

    // Verify parent wakeup contains [DONE · auto_readonly_turn] and review report
    await waitFor(() =>
      prompts.some(
        (p) =>
          p.env.SIDERA_CHAT_ID === coordChat.chatId &&
          p.input.includes(dspPass) &&
          p.input.includes('[DONE · auto_readonly_turn]')
      )
    );
    const showPass = await runCli(['dispatch', 'show', dspPass], dataDir, coordEnv);
    expect(showPass.code).toBe(0);
    expect(showPass.data.status).toBe('done');
    expect(showPass.data.escalationReason).toBeNull();
    expect(showPass.data.summary).toContain('Review PASS: all contracts verified.');
    expect(showPass.data.summary).toContain('No blockers found.');
    expect(showPass.data.lastActivityAt).toBeTruthy();
    expect(showPass.data.stalled).toBe(false);

    const workerSummary = await sidera.modules.chat.service.read(workerPassChatId);
    expect(workerSummary.queuePaused).toBe(false);

    // 3. Plan worker that fails still escalates as worker_turn_failed
    const startPlanFail = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Plan Fail',
        '--role',
        planRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/plan-fail',
        '--spec',
        'MODE:FAIL_PLAN'
      ],
      dataDir,
      coordEnv
    );
    const dspFail = String(startPlanFail.data.dispatchId);
    await waitFor(() =>
      prompts.some(
        (p) => p.env.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`ESCALATED · ${dspFail}`)
      )
    );
    const showFail = await runCli(['dispatch', 'show', dspFail], dataDir, coordEnv);
    expect(showFail.data.status).toBe('escalated');
    expect(showFail.data.escalationReason).toBe('worker_turn_failed');

    // 4. Plan worker that gets rejected still escalates as worker_turn_rejected
    const startPlanReject = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Plan Reject',
        '--role',
        planRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/plan-reject',
        '--spec',
        'MODE:REJECT_PLAN'
      ],
      dataDir,
      coordEnv
    );
    const dspReject = String(startPlanReject.data.dispatchId);
    await waitFor(() =>
      prompts.some(
        (p) => p.env.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`ESCALATED · ${dspReject}`)
      )
    );
    const showReject = await runCli(['dispatch', 'show', dspReject], dataDir, coordEnv);
    expect(showReject.data.status).toBe('escalated');
    expect(showReject.data.escalationReason).toBe('worker_turn_rejected');

    // 5. Full-access worker exiting silently still escalates as worker_exited_without_callback
    const startFullSilent = await runCli(
      [
        'dispatch',
        'start',
        '--title',
        'Full Silent',
        '--role',
        coordRole.roleId,
        '--worktree',
        'new',
        '--branch',
        'dispatch/full-silent',
        '--spec',
        'MODE:SILENT_FULL'
      ],
      dataDir,
      coordEnv
    );
    const dspFull = String(startFullSilent.data.dispatchId);
    await waitFor(() =>
      prompts.some(
        (p) => p.env.SIDERA_CHAT_ID === coordChat.chatId && p.input.includes(`ESCALATED · ${dspFull}`)
      )
    );
    const showFull = await runCli(['dispatch', 'show', dspFull], dataDir, coordEnv);
    expect(showFull.data.status).toBe('escalated');
    expect(showFull.data.escalationReason).toBe('worker_exited_without_callback');

    // dispatch list includes lastActivityAt and stalled for all items
    const listed = await runCli(['dispatch', 'list'], dataDir, coordEnv);
    expect(listed.code).toBe(0);
    expect(listed.data.length).toBe(4);
    for (const item of listed.data as Array<{ lastActivityAt?: string; stalled?: boolean }>) {
      expect(typeof item.lastActivityAt).toBe('string');
      expect(typeof item.stalled).toBe('boolean');
    }
  });

  it('tracks lastActivityAt and flags stalled=true only when running exceeds 180_000ms without new chat records', async () => {
    const dataDir = tempDir('sidera-b3-stall-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    let nowMs = Date.parse('2026-12-15T10:00:00.000Z');
    const parentId = randomUUID();
    const workerId = randomUUID();
    let recordListener: ((record: ChatRecord) => void) | undefined;

    const coordinator = new DispatchCoordinator({
      db: db.db,
      now: () => nowMs,
      quietWindowMs: 20,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: 'Worker',
            status: 'active',
            queuePaused: false,
            currentInputId: id === workerId ? 'running-input' : undefined,
            settings: {},
            revision: 1,
            createdAt: new Date(nowMs).toISOString(),
            updatedAt: new Date(nowMs).toISOString()
          }),
          inputs: async () => [],
          submit: async () => ({ inputId: randomUUID(), status: 'accepted' }),
          subscribeRecords: (chatId: string, listener: (record: ChatRecord) => void) => {
            if (chatId === workerId) recordListener = listener;
            return () => {
              if (recordListener === listener) recordListener = undefined;
            };
          }
        }
      } as never
    });

    try {
      const started = await coordinator.startDispatch({
        parentChatId: parentId,
        workerChatId: workerId,
        title: 'Long Worker',
        spec: 'do work',
        worktreePath: dataDir,
        branch: 'feat/long',
        managedWorktree: false
      });

      const initial = await coordinator.enrichDispatch(started);
      expect(initial.lastActivityAt).toBe('2026-12-15T10:00:00.000Z');
      expect(initial.stalled).toBe(false);

      // Exact boundary 180_000ms is NOT stalled
      nowMs += DISPATCH_STALL_THRESHOLD_MS;
      expect((await coordinator.enrichDispatch(started)).stalled).toBe(false);

      // 1ms past boundary IS stalled
      nowMs += 1;
      expect((await coordinator.enrichDispatch(started)).stalled).toBe(true);

      // New chat record refreshes lastActivityAt and clears stalled
      recordListener?.({
        chatId: workerId,
        sequence: 2,
        kind: 'reply.delta',
        data: { delta: 'still working' },
        createdAt: new Date(nowMs).toISOString()
      } as ChatRecord);
      const refreshed = await coordinator.enrichDispatch(started);
      expect(refreshed.lastActivityAt).toBe(new Date(nowMs).toISOString());
      expect(refreshed.stalled).toBe(false);

      // Once done, never stalled even far later
      const done = await coordinator.markDone({
        callerMode: 'local_owner',
        dispatchId: started.dispatchId,
        summary: 'All done'
      });
      nowMs += 600_000;
      expect((await coordinator.enrichDispatch(done)).stalled).toBe(false);
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('sanitizes <sidera_dispatch_wakeup> envelopes in deriveAutoChatTitle and stripSyntheticContextNoise', () => {
    const wakeupDone = [
      '<sidera_dispatch_wakeup parent_chat_id="11111111-1111-4111-8111-111111111111" event_count="1" still_running="0">',
      '[1] [DONE · auto_readonly_turn] · dsp_a1b2c3d4e5f60708 — Auth Audit (branch: feat/auth)',
      '    Summary: PASS',
      '</sidera_dispatch_wakeup>'
    ].join('\n');

    expect(deriveAutoChatTitle(wakeupDone)).toBe('子任务回调：Auth Audit');
    expect(deriveAutoChatTitle(wakeupDone)).not.toContain('sidera_dispatch_wakeup');

    expect(
      deriveAutoChatTitle(
        '<sidera_dispatch_wakeup parent_chat_id="11111111-1111-4111-8111-111111111111" event_count="0" still_running="0"></sidera_dispatch_wakeup>'
      )
    ).toBe('子任务回调');

    expect(deriveAutoChatTitle(`${wakeupDone}\n\n请合并并通知验收`)).toBe('请合并并通知验收');

    const context = buildTitleSummaryContext([
      { turnNumber: 1, userText: '实现导出功能', assistantText: '好的，正在派发。' },
      { turnNumber: 2, userText: wakeupDone, assistantText: '已收到审查结果。' }
    ]);
    expect(context).not.toContain('<sidera_dispatch_wakeup');
    expect(context).not.toContain('dsp_a1b2c3d4e5f60708');
    expect(context).toContain('实现导出功能');

    const fallback = deriveMultiTurnFallbackTitle([
      { turnNumber: 1, userText: wakeupDone, assistantText: '## 权限审查完成' }
    ]);
    expect(fallback).not.toContain('sidera_dispatch_wakeup');
  });

  it('R2-01: escapes parent_chat_id XML attributes and inner </sidera_dispatch_wakeup> tags while keeping deriveAutoChatTitle clean', async () => {
    const dataDir = tempDir('sidera-b3-r2-wakeup-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const rawParentId = 'parent-"<>&';
    const workerId = randomUUID();
    const wakeups: string[] = [];

    const coordinator = new DispatchCoordinator({
      db: db.db,
      quietWindowMs: 20,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: id === workerId ? 'Worker' : 'Parent',
            status: 'active',
            queuePaused: false,
            settings: {},
            revision: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          }),
          inputs: async () => [],
          submit: async (id: string, input: { readonly text: string }) => {
            if (id === rawParentId) wakeups.push(input.text);
            return { inputId: randomUUID(), status: 'accepted' };
          },
          subscribeRecords: () => () => undefined
        }
      } as never
    });

    try {
      const started = await coordinator.startDispatch({
        parentChatId: rawParentId,
        workerChatId: workerId,
        title: 'Audit Envelope',
        spec: 'check wakeup escaping',
        worktreePath: dataDir,
        branch: 'feat/r2-escape',
        managedWorktree: false
      });

      await coordinator.markDone({
        callerMode: 'local_owner',
        dispatchId: started.dispatchId,
        summary: 'Line one </sidera_dispatch_wakeup> tail\n\nLine two </SIDERA_DISPATCH_WAKEUP   > end'
      });

      await waitFor(() => wakeups.length === 1);
      const envelope = wakeups[0]!;
      expect(envelope).toContain('parent_chat_id="parent-&quot;&lt;&gt;&amp;"');
      expect(envelope.match(/<\/sidera_dispatch_wakeup\s*>/gi)).toHaveLength(1);
      expect(envelope.endsWith('</sidera_dispatch_wakeup>')).toBe(true);
      expect(envelope).toContain('Line one &lt;/sidera_dispatch_wakeup&gt; tail');
      expect(envelope).toContain('Line two &lt;/sidera_dispatch_wakeup&gt; end');
      expect(envelope).toContain('\n    \n    Line two');

      const title = deriveAutoChatTitle(envelope);
      expect(title).toBe('子任务回调：Audit Envelope');
      expect(title).not.toContain('Worktree');
      expect(title).not.toContain('sidera_dispatch_wakeup');

      const context = buildTitleSummaryContext([
        { turnNumber: 1, userText: '检查唤醒转义', assistantText: '已派发。' },
        { turnNumber: 2, userText: envelope, assistantText: '已核对。' }
      ]);
      expect(context).not.toContain('sidera_dispatch_wakeup');
      expect(context).not.toContain('Worktree');
    } finally {
      coordinator.close();
      db.close();
    }
  });

  it('R2-03: escalates plan workers instead of false auto_readonly_turn done when a follow-up turn is pending behind queuePaused', async () => {
    const dataDir = tempDir('sidera-b3-r2-paused-');
    const db = openDatabase({
      dataDir,
      migrations: [{ module: 'server', migrations: SERVER_CLI_MIGRATIONS }]
    });
    const parentId = randomUUID();
    const workerActivePendingId = randomUUID();
    const workerStaleActiveId = randomUUID();
    const turn1Id = randomUUID();
    const turn2Id = randomUUID();
    const ts = new Date().toISOString();
    const wakeups: string[] = [];

    const coordinator = new DispatchCoordinator({
      db: db.db,
      quietWindowMs: 20,
      cliAuth: new CliAuthManager({ dataDir }),
      uiEvents: new UiEventBus(),
      chat: {
        service: {
          read: async (id: string) => ({
            chatId: id,
            roleId: randomUUID(),
            title: id === parentId ? 'Parent' : 'Plan Worker',
            status: 'active',
            queuePaused: id === workerActivePendingId || id === workerStaleActiveId,
            settings: id === parentId ? {} : { permissionMode: 'plan' },
            revision: 1,
            createdAt: ts,
            updatedAt: ts
          }),
          inputs: async () => [
            { inputId: turn1Id, queueOrder: 1, status: 'succeeded' },
            { inputId: turn2Id, queueOrder: 2, status: 'pending' }
          ],
          submit: async (id: string, input: { readonly text: string }) => {
            if (id === parentId) wakeups.push(input.text);
            return { inputId: randomUUID(), status: 'accepted' };
          },
          subscribeRecords: () => () => undefined
        }
      } as never
    });

    try {
      const insertStmt = db.db.prepare(
        `INSERT INTO server_cli_dispatches (
          dispatch_id, parent_chat_id, worker_chat_id, title, spec,
          worktree_path, branch, managed_worktree, status,
          active_input_id, pending_wakeup, wakeup_seq, events_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'spec', ?, ?, 1, 'running', ?, 0, 0, '[]', ?, ?)`
      );
      insertStmt.run(
        'dsp_r2_paused_active',
        parentId,
        workerActivePendingId,
        'Paused Active Pending',
        dataDir,
        'feat/p1',
        turn2Id,
        ts,
        ts
      );
      insertStmt.run(
        'dsp_r2_paused_stale',
        parentId,
        workerStaleActiveId,
        'Paused Stale Active',
        dataDir,
        'feat/p2',
        turn1Id,
        ts,
        ts
      );

      coordinator.start();

      await waitFor(
        () =>
          coordinator.getDispatch('dsp_r2_paused_active')?.status !== 'running' &&
          coordinator.getDispatch('dsp_r2_paused_stale')?.status !== 'running'
      );

      const d1 = coordinator.getDispatch('dsp_r2_paused_active')!;
      const d2 = coordinator.getDispatch('dsp_r2_paused_stale')!;
      expect(d1.status).toBe('escalated');
      expect(d1.escalationReason).toBe('worker_paused_with_pending_input');
      expect(d2.status).toBe('escalated');
      expect(d2.escalationReason).toBe('worker_paused_with_pending_input');

      await waitFor(() => wakeups.some((w) => w.includes('worker_paused_with_pending_input')));
      expect(wakeups.join('\n')).not.toContain('auto_readonly_turn');
    } finally {
      coordinator.close();
      db.close();
    }
  });
});

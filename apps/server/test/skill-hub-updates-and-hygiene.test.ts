import { createHash } from 'node:crypto';
import {
  existsSync,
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
import { gzipSync } from 'node:zlib';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CatalogModuleError } from '@sidera/catalog';

import { createSideraApp, type SideraApp } from '../src/index.js';
import { sendCatalogError } from '../src/routes/catalog.js';
import { registerSkillImportRoutes } from '../src/routes/skills-import.js';
import type { CommandRunRequest, CommandRunResult } from '../src/runtime-updater.js';
import {
  createSkillUpdater,
  type SkillUpdateInfo,
  type SkillUpdateJobSnapshot,
  type SkillUpdatesListResult
} from '../src/skill-updater.js';

const RUNTIME_ID = '00000000-0000-4000-8000-0000000000cc';

const tempDirs: string[] = [];
const openApps: SideraApp[] = [];

function makeTempDir(prefix = 'sidera-c1-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSkillPackage(name: string, description: string, body = '# body\n') {
  return {
    format: 'sidera-skill-v1' as const,
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8' as const,
        content: `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}`
      }
    ]
  };
}

function writeSkillDir(
  dir: string,
  name: string,
  description: string,
  body = '# body\n',
  extraFiles: Record<string, string | Buffer> = {}
): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}`
  );
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

interface TarEntrySpec {
  readonly name: string;
  readonly content?: string | Buffer;
  readonly typeflag?: string;
  readonly linkname?: string;
}

function buildTarGz(entries: readonly TarEntrySpec[]): { readonly buffer: Buffer; readonly digest: string } {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === 'string'
          ? Buffer.from(entry.content, 'utf8')
          : entry.content;
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? '0', 156, 1, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(100, Buffer.byteLength(entry.linkname)), 'utf8');
    }
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  const buffer = gzipSync(Buffer.concat(blocks));
  const digest = `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
  return { buffer, digest };
}

function injectJson(
  workbench: SideraApp,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  payload?: unknown
) {
  return workbench.app.inject({
    method,
    url,
    headers: {
      host: '127.0.0.1:4519',
      ...(payload === undefined ? {} : { 'content-type': 'application/json' })
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) })
  });
}

async function createTestApp(hostSkillDirectories: readonly string[] = []): Promise<SideraApp> {
  const workbench = await createSideraApp({
    dataDir: makeTempDir('sidera-c1-data-'),
    hostSkillDirectories,
    runtimeAdapters: [
      {
        descriptor: {
          runtimeId: RUNTIME_ID,
          kind: 'codex',
          displayName: 'Test Codex',
          capabilities: {}
        }
      }
    ],
    catalogSecretStore: {
      putNew: async () => undefined,
      replaceOwned: async () => undefined,
      read: async () => 'synthetic-secret',
      deleteOwned: async () => undefined
    }
  });
  openApps.push(workbench);
  return workbench;
}

async function createImportedSkill(
  workbench: SideraApp,
  name: string,
  body = '# v1\n',
  extraConfig: Record<string, unknown> = {}
) {
  const created = await workbench.modules.catalog.service.createResource({
    kind: 'skill',
    name,
    description: `${name} desc`,
    ownership: { kind: 'shared' },
    configuration: {
      importedFromHost: true,
      skillSlug: name,
      sources: ['agents'],
      ...extraConfig
    }
  });
  return workbench.modules.catalog.service.saveResourcePackage(
    created.resourceId,
    created.revision,
    { actor: 'local-owner', action: 'manage' },
    makeSkillPackage(name, `${name} desc`, body)
  );
}

function writeSkillLock(homeDir: string, skills: Record<string, unknown>): string {
  const agentsDir = path.join(homeDir, '.agents');
  mkdirSync(agentsDir, { recursive: true });
  const lockPath = path.join(agentsDir, '.skill-lock.json');
  writeFileSync(lockPath, JSON.stringify({ version: 3, skills }, null, 2));
  return lockPath;
}

async function createRouteServer(
  workbench: SideraApp,
  hostSkillDirectories: readonly string[],
  updater: ReturnType<typeof createSkillUpdater>,
  homeDir?: string
) {
  const server = Fastify();
  server.setErrorHandler((error, _req, reply) => {
    if (error instanceof CatalogModuleError) return sendCatalogError(reply, error);
    throw error;
  });
  registerSkillImportRoutes(server, workbench.modules.catalog, hostSkillDirectories, {
    skillUpdater: updater,
    ...(homeDir === undefined ? {} : { homeDir })
  });
  await server.ready();
  return server;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (openApps.length > 0) await openApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('C1 Task 2: catalog revision propagation and orphan runtime_config cleanup', () => {
  it('advances active mounted roles when PUT /api/resources/:resourceId/package creates a new revision while leaving archived and unmounted roles untouched', async () => {
    const workbench = await createTestApp();

    const created = await injectJson(workbench, 'POST', '/api/resources', {
      kind: 'skill',
      name: 'shared-skill',
      description: 'v1'
    });
    expect(created.statusCode).toBe(201);
    const skill = created.json().data as { resourceId: string; revision: number };

    const put1 = await injectJson(workbench, 'PUT', `/api/resources/${skill.resourceId}/package`, {
      expectedRevision: skill.revision,
      package: makeSkillPackage('shared-skill', 'v1', 'first')
    });
    expect(put1.statusCode).toBe(200);
    const rev1 = (put1.json().data as { revision: number }).revision;

    const activeMounted = await workbench.modules.catalog.service.createRole({
      name: 'Active Mounted',
      resources: [{ resourceId: skill.resourceId, revision: rev1 }]
    });
    const archivedMounted = await workbench.modules.catalog.service.createRole({
      name: 'Archived Mounted',
      resources: [{ resourceId: skill.resourceId, revision: rev1 }]
    });
    await workbench.modules.catalog.service.archiveRole(
      archivedMounted.roleId,
      archivedMounted.revision
    );
    const unmounted = await workbench.modules.catalog.service.createRole({
      name: 'Unmounted',
      resources: []
    });

    const put2 = await injectJson(workbench, 'PUT', `/api/resources/${skill.resourceId}/package`, {
      expectedRevision: rev1,
      package: makeSkillPackage('shared-skill', 'v2', 'second')
    });
    expect(put2.statusCode).toBe(200);
    const rev2 = (put2.json().data as { revision: number }).revision;
    expect(rev2).toBe(rev1 + 1);

    const activeAfter = await workbench.modules.catalog.service.getRole({
      roleId: activeMounted.roleId
    });
    expect(activeAfter.resources).toEqual([{ resourceId: skill.resourceId, revision: rev2 }]);
    expect(activeAfter.revision).toBe(activeMounted.revision + 1);

    const archivedAfter = await workbench.modules.catalog.service.getRole({
      roleId: archivedMounted.roleId
    });
    expect(archivedAfter.archived).toBe(true);
    expect(archivedAfter.resources).toEqual([{ resourceId: skill.resourceId, revision: rev1 }]);

    const unmountedAfter = await workbench.modules.catalog.service.getRole({
      roleId: unmounted.roleId
    });
    expect(unmountedAfter.revision).toBe(unmounted.revision);
  });

  it('archives an unreferenced runtimeConfigId when PATCH /api/roles/:roleId replaces or clears it, keeps shared/archived-role refs, and never fails on archive errors', async () => {
    const workbench = await createTestApp();
    const { service } = workbench.modules.catalog;

    const cfgOrphan = await service.createRuntimeConfig({
      name: 'Orphan',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'openai', modelId: 'gpt-old' }
    });
    const cfgCleared = await service.createRuntimeConfig({
      name: 'Cleared',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'openai', modelId: 'gpt-clear' }
    });
    const cfgShared = await service.createRuntimeConfig({
      name: 'Shared',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'openai', modelId: 'gpt-shared' }
    });
    const cfgArchivedRef = await service.createRuntimeConfig({
      name: 'ArchivedRef',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'openai', modelId: 'gpt-arch' }
    });
    const cfgNext = await service.createRuntimeConfig({
      name: 'Next',
      runtimeId: RUNTIME_ID,
      model: { providerId: 'openai', modelId: 'gpt-new' }
    });

    const roleSolo = await service.createRole({
      name: 'Solo',
      runtimeConfigId: cfgOrphan.runtimeConfigId
    });
    const roleClear = await service.createRole({
      name: 'Clear',
      runtimeConfigId: cfgCleared.runtimeConfigId
    });
    const roleSharedA = await service.createRole({
      name: 'Shared A',
      runtimeConfigId: cfgShared.runtimeConfigId
    });
    await service.createRole({
      name: 'Shared B',
      runtimeConfigId: cfgShared.runtimeConfigId
    });
    const roleArchActive = await service.createRole({
      name: 'Arch Active',
      runtimeConfigId: cfgArchivedRef.runtimeConfigId
    });
    const roleArchOther = await service.createRole({
      name: 'Arch Other',
      runtimeConfigId: cfgArchivedRef.runtimeConfigId
    });
    await service.archiveRole(roleArchOther.roleId, roleArchOther.revision);

    const res1 = await injectJson(workbench, 'PATCH', `/api/roles/${roleSolo.roleId}`, {
      expectedRevision: roleSolo.revision,
      runtimeConfigId: cfgNext.runtimeConfigId
    });
    expect(res1.statusCode).toBe(200);
    expect(
      (await service.getRuntimeConfig({ runtimeConfigId: cfgOrphan.runtimeConfigId })).archived
    ).toBe(true);
    expect(
      (await service.getRuntimeConfig({ runtimeConfigId: cfgNext.runtimeConfigId })).archived
    ).toBe(false);

    const resClear = await injectJson(workbench, 'PATCH', `/api/roles/${roleClear.roleId}`, {
      expectedRevision: roleClear.revision,
      runtimeConfigId: null
    });
    expect(resClear.statusCode).toBe(200);
    expect(
      (await service.getRuntimeConfig({ runtimeConfigId: cfgCleared.runtimeConfigId })).archived
    ).toBe(true);

    const res2 = await injectJson(workbench, 'PATCH', `/api/roles/${roleSharedA.roleId}`, {
      expectedRevision: roleSharedA.revision,
      runtimeConfigId: cfgNext.runtimeConfigId
    });
    expect(res2.statusCode).toBe(200);
    expect(
      (await service.getRuntimeConfig({ runtimeConfigId: cfgShared.runtimeConfigId })).archived
    ).toBe(false);

    const res3 = await injectJson(workbench, 'PATCH', `/api/roles/${roleArchActive.roleId}`, {
      expectedRevision: roleArchActive.revision,
      runtimeConfigId: cfgNext.runtimeConfigId
    });
    expect(res3.statusCode).toBe(200);
    expect(
      (await service.getRuntimeConfig({ runtimeConfigId: cfgArchivedRef.runtimeConfigId })).archived
    ).toBe(false);

    // Concurrent archive failure must not break the primary role PATCH
    const cfgErr = await service.createRuntimeConfig({ name: 'Err', runtimeId: RUNTIME_ID });
    const roleErr = await service.createRole({ name: 'ErrRole', runtimeConfigId: cfgErr.runtimeConfigId });
    vi.spyOn(service, 'archiveRuntimeConfig').mockRejectedValueOnce(new Error('concurrent conflict'));
    const resErr = await injectJson(workbench, 'PATCH', `/api/roles/${roleErr.roleId}`, {
      expectedRevision: roleErr.revision,
      runtimeConfigId: cfgNext.runtimeConfigId
    });
    expect(resErr.statusCode).toBe(200);
  });
});

describe('C1 Task 1: 4-channel skill version detection, safe updates & queue', () => {
  it('resolves all 4 channels, caches passive checks until refresh=1, handles timeout, and never leaks host paths', async () => {
    const home = makeTempDir('sidera-c1-home-');
    const skillsRoot = path.join(home, '.agents', 'skills');
    mkdirSync(skillsRoot, { recursive: true });
    writeSkillDir(path.join(skillsRoot, 'gh-commit'), 'gh-commit', 'gh-commit desc', '# v1\n');
    writeSkillDir(path.join(skillsRoot, 'gh-nocommit'), 'gh-nocommit', 'gh-nocommit desc', '# host-newer\n');
    writeSkillDir(path.join(skillsRoot, 'host-plain'), 'host-plain', 'host-plain desc', '# host-v2\n');
    writeSkillDir(path.join(skillsRoot, 'host-same'), 'host-same', 'host-same desc', '# v1\n');

    const egoShare = path.join(home, '.local', 'share', 'ego', 'ego-skills');
    writeSkillDir(egoShare, 'ego-browser', 'ego-browser desc', '# ego-v2\n');
    symlinkSync(egoShare, path.join(skillsRoot, 'ego-browser'));

    const oldDigest = `sha256:${'a'.repeat(64)}`;
    const newDigest = `sha256:${'b'.repeat(64)}`;
    writeSkillLock(home, {
      'gh-commit': {
        sourceType: 'github',
        source: 'acme/skills',
        sourceUrl: 'https://github.com/acme/skills.git',
        skillPath: 'skills/gh-commit/SKILL.md',
        commit: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      },
      'gh-nocommit': {
        sourceType: 'github',
        source: 'acme/skills',
        sourceUrl: 'https://github.com/acme/skills.git',
        skillPath: 'skills/gh-nocommit/SKILL.md',
        skillFolderHash: '9999999bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      },
      'gh-timeout': {
        sourceType: 'github',
        source: 'slow/repo',
        sourceUrl: 'https://github.com/slow/repo.git',
        skillPath: 'skills/gh-timeout/SKILL.md',
        commit: '2222222aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      },
      'lark-approval': {
        sourceType: 'well-known',
        source: 'open.feishu.cn',
        sourceBaseUrl: 'https://open.feishu.cn/lark-cli/skills/regular',
        sourceUrl: 'https://open.feishu.cn/lark-cli/skills/regular/.well-known/agent-skills/lark-approval.tar.gz',
        wellKnownDigest: oldDigest
      },
      'wk-insecure': {
        sourceType: 'well-known',
        sourceBaseUrl: 'http://insecure.example.test/skills',
        sourceUrl: 'http://insecure.example.test/skills/.well-known/agent-skills/wk-insecure.tar.gz',
        wellKnownDigest: oldDigest
      }
    });

    const workbench = await createTestApp([skillsRoot]);
    const ghCommit = await createImportedSkill(workbench, 'gh-commit');
    const ghNoCommit = await createImportedSkill(workbench, 'gh-nocommit');
    const ghTimeout = await createImportedSkill(workbench, 'gh-timeout');
    const wkSkill = await createImportedSkill(workbench, 'lark-approval');
    const wkInsecure = await createImportedSkill(workbench, 'wk-insecure');
    const hostPlain = await createImportedSkill(workbench, 'host-plain');
    const hostSame = await createImportedSkill(workbench, 'host-same');
    const egoSkill = await createImportedSkill(workbench, 'ego-browser');
    const localCreated = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'my-local-skill',
      description: 'local',
      ownership: { kind: 'shared' },
      configuration: {}
    });

    const probeGitHead = vi.fn(async (url: string) => {
      if (url === 'https://github.com/acme/skills.git') {
        return '3333333ccccccccccccccccccccccccccccccccc';
      }
      throw new Error('git ls-remote timeout for https://user:secret@slow.example/repo.git');
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://open.feishu.cn/lark-cli/skills/regular/.well-known/agent-skills/index.json') {
        return new Response(
          JSON.stringify({
            skills: [
              {
                name: 'lark-approval',
                url: 'https://open.feishu.cn/lark-cli/skills/regular/.well-known/agent-skills/lark-approval.tar.gz',
                digest: newDigest
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch ${url}`);
    });

    const updater = createSkillUpdater({
      catalog: workbench.modules.catalog,
      hostSkillDirectories: [{ source: 'agents', path: skillsRoot }],
      homeDir: home,
      probeGitHead,
      fetch: fetchMock as unknown as typeof globalThis.fetch
    });
    const server = await createRouteServer(workbench, [skillsRoot], updater);
    try {
      const res1 = await server.inject({ method: 'GET', url: '/api/skills/updates' });
      expect(res1.statusCode).toBe(200);
      expect(res1.headers['cache-control']).toBe('no-store');
      expect(res1.body).not.toContain(home);
      expect(res1.body).not.toContain('secret');

      const data1 = res1.json().data as SkillUpdatesListResult;
      expect(data1.cached).toBe(false);
      // acme/skills is shared by gh-commit and gh-nocommit -> deduped to 1 probe
      expect(probeGitHead).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect(data1.items[ghCommit.resourceId]).toMatchObject({
        strategy: 'github',
        strategyLabel: 'GitHub 技能源',
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        installedVersion: '1111111',
        latestVersion: '3333333',
        displayCommand: 'npx skills update gh-commit'
      } satisfies Partial<SkillUpdateInfo>);

      expect(data1.items[ghNoCommit.resourceId]).toMatchObject({
        strategy: 'github',
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true
      });

      expect(data1.items[ghTimeout.resourceId]).toMatchObject({
        strategy: 'github',
        status: 'check_failed',
        updateAvailable: false
      });

      expect(data1.items[wkSkill.resourceId]).toMatchObject({
        strategy: 'well_known',
        strategyLabel: 'Well-Known 制品源',
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true
      });

      expect(data1.items[wkInsecure.resourceId]).toMatchObject({
        strategy: 'well_known',
        status: 'check_failed',
        updateAvailable: false
      });

      expect(data1.items[hostPlain.resourceId]).toMatchObject({
        strategy: 'host_directory',
        strategyLabel: '本机技能目录',
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        installedVersion: `库内 r${hostPlain.revision}`,
        latestVersion: '本机新版'
      });

      expect(data1.items[hostSame.resourceId]).toMatchObject({
        strategy: 'host_directory',
        status: 'up_to_date',
        updateAvailable: false
      });

      expect(data1.items[egoSkill.resourceId]).toMatchObject({
        strategy: 'cli_coupled',
        strategyLabel: '随本机 CLI 更新',
        status: 'update_available',
        updateAvailable: true,
        canOneClickUpdate: true,
        displayCommand: 'ego-browser upgrade'
      });

      expect(data1.items[localCreated.resourceId]).toMatchObject({
        strategy: 'local_created',
        strategyLabel: '本地自建',
        sourceLabel: null,
        status: 'up_to_date',
        updateAvailable: false,
        canOneClickUpdate: false
      });

      // Cached second call does not re-probe remote GitHub or well-known index
      const res2 = await server.inject({ method: 'GET', url: '/api/skills/updates?refresh=0' });
      expect(res2.statusCode).toBe(200);
      expect((res2.json().data as SkillUpdatesListResult).cached).toBe(true);
      expect(probeGitHead).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // refresh=1 bypasses cache
      const res3 = await server.inject({ method: 'GET', url: '/api/skills/updates?refresh=1' });
      expect(res3.statusCode).toBe(200);
      expect((res3.json().data as SkillUpdatesListResult).cached).toBe(false);
      expect(probeGitHead).toHaveBeenCalledTimes(4);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Unknown query parameter rejected
      const badQuery = await server.inject({ method: 'GET', url: '/api/skills/updates?foo=1' });
      expect(badQuery.statusCode).toBe(400);
    } finally {
      await updater.close();
      await server.close();
    }
  });

  it('updates github skill via sparse checkout in 0o700 temp dir, bumps mounted roles, leaves ~/.agents untouched, prevents update loop, and cleans up temp dir on failure/symlink', async () => {
    const home = makeTempDir('sidera-c1-gh-home-');
    const skillsRoot = path.join(home, '.agents', 'skills');
    const hostSkillDir = writeSkillDir(path.join(skillsRoot, 'design-md'), 'design-md', 'design-md desc', '# v1\n');
    const lockPath = writeSkillLock(home, {
      'design-md': {
        sourceType: 'github',
        source: 'acme/stitch-skills',
        sourceUrl: 'https://github.com/acme/stitch-skills.git',
        skillPath: 'plugins/stitch/skills/design-md/SKILL.md',
        commit: '1111111111111111111111111111111111111111'
      },
      'evil-skill': {
        sourceType: 'github',
        source: 'acme/evil-skills',
        sourceUrl: 'https://github.com/acme/evil-skills.git',
        skillPath: 'skills/evil-skill/SKILL.md',
        commit: '1111111111111111111111111111111111111111'
      }
    });
    const hostBefore = readFileSync(path.join(hostSkillDir, 'SKILL.md'));
    const lockBefore = readFileSync(lockPath);

    const workbench = await createTestApp([skillsRoot]);
    const skill = await createImportedSkill(workbench, 'design-md', '# v1\n');
    const evil = await createImportedSkill(workbench, 'evil-skill', '# v1\n');
    const role = await workbench.modules.catalog.service.createRole({
      name: 'Designer',
      resources: [{ resourceId: skill.resourceId, revision: skill.revision }]
    });

    const newSha = '4444444444444444444444444444444444444444';
    const seenTempDirs: string[] = [];
    const seenModes: number[] = [];
    const commands: CommandRunRequest[] = [];
    let activeRepoUrl = '';

    const runCommand = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      commands.push(req);
      const args = [...req.args];
      const cloneIdx = args.indexOf('clone');
      if (cloneIdx >= 0) {
        activeRepoUrl = args[args.length - 2]!;
        const repoDir = args[args.length - 1]!;
        const parentDir = path.dirname(repoDir);
        seenTempDirs.push(parentDir);
        seenModes.push(statSync(parentDir).mode & 0o777);
        mkdirSync(repoDir, { recursive: true });
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (args.includes('sparse-checkout')) {
        const cIdx = args.indexOf('-C');
        const repoDir = args[cIdx + 1]!;
        const sparseTarget = args[args.length - 1]!;
        const fullTarget = path.join(repoDir, sparseTarget);
        if (activeRepoUrl.includes('evil-skills')) {
          writeSkillDir(fullTarget, 'evil-skill', 'evil', '# v2\n');
          symlinkSync('/etc/passwd', path.join(fullTarget, 'leak.txt'));
        } else {
          writeSkillDir(fullTarget, 'design-md', 'design-md v2', '# v2 from github\n', {
            'references/guide.md': 'updated guide\n'
          });
        }
        return { exitCode: 0, signal: null, timedOut: false, stdout: 'ok', stderr: '' };
      }
      if (args.includes('rev-parse')) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: `${newSha}\n`, stderr: '' };
      }
      throw new Error(`Unexpected command: ${req.command} ${args.join(' ')}`);
    });

    const updater = createSkillUpdater({
      catalog: workbench.modules.catalog,
      hostSkillDirectories: [{ source: 'agents', path: skillsRoot }],
      homeDir: home,
      probeGitHead: async () => newSha,
      runCommand
    });
    const server = await createRouteServer(workbench, [skillsRoot], updater);
    try {
      const updateRes = await server.inject({
        method: 'POST',
        url: `/api/skills/${skill.resourceId}/update`,
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(updateRes.statusCode).toBe(200);
      const job = updateRes.json().data as SkillUpdateJobSnapshot;
      expect(job.status).toBe('succeeded');
      expect(job.updated).toBe(true);
      expect(job.currentVersion).toBe(newSha.slice(0, 7));
      expect(job.updatedRoleIds).toEqual([role.roleId]);
      expect(seenModes[0]).toBe(0o700);
      expect(existsSync(seenTempDirs[0]!)).toBe(false);

      // Verify catalog updated with new package & configuration metadata
      const refreshed = await workbench.modules.catalog.service.getResource({
        resourceId: skill.resourceId
      });
      expect(refreshed.configuration.upstreamCommit).toBe(newSha);
      expect(refreshed.configuration.packageHash).toBe(
        refreshed.package && 'packageHash' in refreshed.package
          ? refreshed.package.packageHash
          : undefined
      );
      const pkg = await workbench.modules.catalog.service.readResourcePackage(
        { resourceId: skill.resourceId, revision: refreshed.revision },
        { actor: 'local-owner', action: 'manage' }
      );
      expect('files' in pkg && pkg.files.some((f) => f.path === 'references/guide.md')).toBe(true);

      // Mounted role advanced to exact latest revision
      const roleAfter = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
      expect(roleAfter.resources).toEqual([
        { resourceId: skill.resourceId, revision: refreshed.revision }
      ]);

      // Host ~/.agents remains completely untouched
      expect(readFileSync(path.join(hostSkillDir, 'SKILL.md'))).toEqual(hostBefore);
      expect(readFileSync(lockPath)).toEqual(lockBefore);

      // Subsequent check reports up_to_date (no infinite loop from untouched old host copy!)
      const checkAfter = await updater.listUpdates({ refresh: true });
      expect(checkAfter.items[skill.resourceId]).toMatchObject({
        status: 'up_to_date',
        updateAvailable: false,
        installedVersion: newSha.slice(0, 7)
      });

      // Symlink inside remote repo rejected and temp dir cleaned up
      const evilRes = await server.inject({
        method: 'POST',
        url: `/api/skills/${evil.resourceId}/update`,
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(evilRes.statusCode).toBe(502);
      expect(existsSync(seenTempDirs[1]!)).toBe(false);
    } finally {
      await updater.close();
      await server.close();
    }
  });

  it('updates well-known skill with SHA-256 verification and rejects digest mismatch, oversize, traversal, symlink, and hardlink archives', async () => {
    const home = makeTempDir('sidera-c1-wk-home-');
    const skillsRoot = path.join(home, '.agents', 'skills');
    const hostDir = writeSkillDir(path.join(skillsRoot, 'lark-doc'), 'lark-doc', 'lark-doc desc', '# v1\n');

    const goodArchive = buildTarGz([
      { name: 'lark-doc/', typeflag: '5' },
      {
        name: 'lark-doc/SKILL.md',
        content: '---\nname: lark-doc\ndescription: "lark-doc v2"\n---\n\n# v2 from well-known\n'
      },
      { name: 'lark-doc/asset.bin', content: Buffer.from([0x00, 0xff, 0x01, 0x02]) }
    ]);
    const symlinkArchive = buildTarGz([
      { name: 'SKILL.md', content: '---\nname: bad-sym\ndescription: "x"\n---\n' },
      { name: 'link', typeflag: '2', linkname: '/etc/passwd' }
    ]);
    const hardlinkArchive = buildTarGz([
      { name: 'SKILL.md', content: '---\nname: bad-hard\ndescription: "x"\n---\n' },
      { name: 'hard', typeflag: '1', linkname: '/etc/passwd' }
    ]);
    const traversalArchive = buildTarGz([
      { name: 'SKILL.md', content: '---\nname: bad-trav\ndescription: "x"\n---\n' },
      { name: '../escape.txt', content: 'nope' }
    ]);

    const base = 'https://open.feishu.cn/lark-cli/skills/regular';
    writeSkillLock(home, {
      'lark-doc': {
        sourceType: 'well-known',
        source: 'open.feishu.cn',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/lark-doc.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      },
      'bad-digest': {
        sourceType: 'well-known',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/bad-digest.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      },
      'bad-sym': {
        sourceType: 'well-known',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/bad-sym.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      },
      'bad-hard': {
        sourceType: 'well-known',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/bad-hard.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      },
      'bad-trav': {
        sourceType: 'well-known',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/bad-trav.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      },
      'bad-size': {
        sourceType: 'well-known',
        sourceBaseUrl: base,
        sourceUrl: `${base}/.well-known/agent-skills/bad-size.tar.gz`,
        wellKnownDigest: `sha256:${'0'.repeat(64)}`
      }
    });

    const workbench = await createTestApp([skillsRoot]);
    const good = await createImportedSkill(workbench, 'lark-doc', '# v1\n');
    const badDigest = await createImportedSkill(workbench, 'bad-digest');
    const badSym = await createImportedSkill(workbench, 'bad-sym');
    const badHard = await createImportedSkill(workbench, 'bad-hard');
    const badTrav = await createImportedSkill(workbench, 'bad-trav');
    const badSize = await createImportedSkill(workbench, 'bad-size');
    const role = await workbench.modules.catalog.service.createRole({
      name: 'Docs Agent',
      resources: [{ resourceId: good.resourceId, revision: good.revision }]
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/index.json')) {
        return new Response(
          JSON.stringify({
            skills: [
              { name: 'lark-doc', digest: goodArchive.digest, url: `${base}/.well-known/agent-skills/lark-doc.tar.gz` },
              { name: 'bad-digest', digest: `sha256:${'f'.repeat(64)}`, url: `${base}/.well-known/agent-skills/bad-digest.tar.gz` },
              { name: 'bad-sym', digest: symlinkArchive.digest, url: `${base}/.well-known/agent-skills/bad-sym.tar.gz` },
              { name: 'bad-hard', digest: hardlinkArchive.digest, url: `${base}/.well-known/agent-skills/bad-hard.tar.gz` },
              { name: 'bad-trav', digest: traversalArchive.digest, url: `${base}/.well-known/agent-skills/bad-trav.tar.gz` },
              { name: 'bad-size', digest: `sha256:${'e'.repeat(64)}`, url: `${base}/.well-known/agent-skills/bad-size.tar.gz` }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('lark-doc.tar.gz') || url.endsWith('bad-digest.tar.gz')) {
        return new Response(new Uint8Array(goodArchive.buffer), { status: 200 });
      }
      if (url.endsWith('bad-sym.tar.gz')) return new Response(new Uint8Array(symlinkArchive.buffer), { status: 200 });
      if (url.endsWith('bad-hard.tar.gz')) return new Response(new Uint8Array(hardlinkArchive.buffer), { status: 200 });
      if (url.endsWith('bad-trav.tar.gz')) return new Response(new Uint8Array(traversalArchive.buffer), { status: 200 });
      if (url.endsWith('bad-size.tar.gz')) {
        return new Response(new Uint8Array(8 * 1024 * 1024 + 16), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const updater = createSkillUpdater({
      catalog: workbench.modules.catalog,
      hostSkillDirectories: [{ source: 'agents', path: skillsRoot }],
      homeDir: home,
      fetch: fetchMock as unknown as typeof globalThis.fetch
    });
    try {
      const job = await updater.updateSkill(good.resourceId);
      expect(job.status).toBe('succeeded');
      expect(job.updated).toBe(true);
      expect(job.updatedRoleIds).toEqual([role.roleId]);

      const updatedRes = await workbench.modules.catalog.service.getResource({ resourceId: good.resourceId });
      expect(updatedRes.configuration.wellKnownDigest).toBe(goodArchive.digest);
      const pkg = await workbench.modules.catalog.service.readResourcePackage(
        { resourceId: good.resourceId, revision: updatedRes.revision },
        { actor: 'local-owner', action: 'manage' }
      );
      expect('files' in pkg && pkg.files.find((f) => f.path === 'asset.bin')?.encoding).toBe('base64');

      const roleAfter = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
      expect(roleAfter.resources).toEqual([{ resourceId: good.resourceId, revision: updatedRes.revision }]);

      // Stale host copy must not cause false update_available loop
      expect(readFileSync(path.join(hostDir, 'SKILL.md'), 'utf8')).toContain('# v1');
      const after = await updater.listUpdates({ refresh: true });
      expect(after.items[good.resourceId]?.status).toBe('up_to_date');

      await expect(updater.updateSkill(badDigest.resourceId)).rejects.toMatchObject({ statusCode: 502 });
      await expect(updater.updateSkill(badSym.resourceId)).rejects.toMatchObject({ statusCode: 502 });
      await expect(updater.updateSkill(badHard.resourceId)).rejects.toMatchObject({ statusCode: 502 });
      await expect(updater.updateSkill(badTrav.resourceId)).rejects.toMatchObject({ statusCode: 502 });
      await expect(updater.updateSkill(badSize.resourceId)).rejects.toMatchObject({ statusCode: 502 });
    } finally {
      await updater.close();
    }
  });

  it('syncs host_directory skills, enforces 400/404/409, runs batch FIFO per lockKey and concurrently across distinct lockKeys, and closes cleanly', async () => {
    const home = makeTempDir('sidera-c1-batch-home-');
    const skillsRoot = path.join(home, '.agents', 'skills');
    writeSkillDir(path.join(skillsRoot, 'local-dir-skill'), 'local-dir-skill', 'local-dir-skill desc', '# host-updated\n');
    writeSkillLock(home, {
      'repo-a-1': {
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/repo-a.git',
        skillPath: 'skills/repo-a-1/SKILL.md',
        commit: '1111111111111111111111111111111111111111'
      },
      'repo-a-2': {
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/repo-a.git',
        skillPath: 'skills/repo-a-2/SKILL.md',
        commit: '1111111111111111111111111111111111111111'
      },
      'repo-b-1': {
        sourceType: 'github',
        sourceUrl: 'https://github.com/acme/repo-b.git',
        skillPath: 'skills/repo-b-1/SKILL.md',
        commit: '1111111111111111111111111111111111111111'
      }
    });

    const workbench = await createTestApp([skillsRoot]);
    const hostSkill = await createImportedSkill(workbench, 'local-dir-skill', '# v1\n');
    const a1 = await createImportedSkill(workbench, 'repo-a-1');
    const a2 = await createImportedSkill(workbench, 'repo-a-2');
    const b1 = await createImportedSkill(workbench, 'repo-b-1');
    const localOnly = await workbench.modules.catalog.service.createResource({
      kind: 'skill',
      name: 'created-in-studio',
      description: 'studio',
      ownership: { kind: 'shared' },
      configuration: {}
    });

    const gates = {
      a1Started: deferred(),
      a1Release: deferred(),
      b1Started: deferred(),
      b1Release: deferred()
    };
    const events: string[] = [];
    const repoUrlByDir = new Map<string, string>();
    const newSha = '5555555555555555555555555555555555555555';
    let repoACloneCount = 0;

    const runCommand = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      const args = [...req.args];
      if (args.includes('clone')) {
        const url = args[args.length - 2]!;
        const dir = args[args.length - 1]!;
        repoUrlByDir.set(dir, url);
        mkdirSync(dir, { recursive: true });
        if (url.includes('repo-a')) {
          repoACloneCount += 1;
          const idx = repoACloneCount;
          events.push(`start:a${idx}`);
          if (idx === 1) {
            gates.a1Started.resolve();
            await gates.a1Release.promise;
          }
          events.push(`done-clone:a${idx}`);
        } else {
          events.push('start:b1');
          gates.b1Started.resolve();
          await gates.b1Release.promise;
          events.push('done-clone:b1');
        }
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (args.includes('sparse-checkout')) {
        const dir = args[args.indexOf('-C') + 1]!;
        const target = args[args.length - 1]!;
        const slug = path.basename(target);
        writeSkillDir(path.join(dir, target), slug, `${slug} v2`, '# v2\n');
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (args.includes('rev-parse')) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: `${newSha}\n`, stderr: '' };
      }
      throw new Error(`Unexpected command ${args.join(' ')}`);
    });

    const updater = createSkillUpdater({
      catalog: workbench.modules.catalog,
      hostSkillDirectories: [{ source: 'agents', path: skillsRoot }],
      homeDir: home,
      probeGitHead: async () => newSha,
      runCommand
    });
    const server = await createRouteServer(workbench, [skillsRoot], updater);
    try {
      // Validation & error codes
      expect((await server.inject({ method: 'POST', url: '/api/skills/not-a-uuid/update', headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(400);
      expect((await server.inject({ method: 'POST', url: '/api/skills/00000000-0000-4000-8000-000000000099/update', headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(404);
      expect((await server.inject({ method: 'POST', url: `/api/skills/${localOnly.resourceId}/update`, headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(409);
      expect((await server.inject({ method: 'POST', url: '/api/skills/updates/batch', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ extra: 1 }) })).statusCode).toBe(400);

      // Host directory sync
      const hostRes = await server.inject({
        method: 'POST',
        url: `/api/skills/${hostSkill.resourceId}/update`,
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(hostRes.statusCode).toBe(200);
      expect((hostRes.json().data as SkillUpdateJobSnapshot).updated).toBe(true);

      // Second host directory sync is idempotent (updated: false)
      const hostRes2 = await server.inject({
        method: 'POST',
        url: `/api/skills/${hostSkill.resourceId}/update`,
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(hostRes2.statusCode).toBe(200);
      expect((hostRes2.json().data as SkillUpdateJobSnapshot).updated).toBe(false);

      // Batch: a1 & a2 share repo-a lockKey (FIFO); b1 has distinct repo-b lockKey (concurrent)
      const batchRes = await server.inject({
        method: 'POST',
        url: '/api/skills/updates/batch',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ resourceIds: [a1.resourceId, a2.resourceId, b1.resourceId] })
      });
      expect(batchRes.statusCode).toBe(200);
      const batchJobs = batchRes.json().data.jobs as SkillUpdateJobSnapshot[];
      expect(batchJobs).toHaveLength(3);
      expect(batchJobs[0]?.status).toBe('running');
      expect(batchJobs[1]?.status).toBe('queued');
      expect(batchJobs[2]?.status).toBe('running');

      await Promise.all([gates.a1Started.promise, gates.b1Started.promise]);
      // a2 must NOT have started while a1 is still running
      expect(events).not.toContain('start:a2');

      // Direct duplicate POST while active returns 409
      const dupRes = await server.inject({
        method: 'POST',
        url: `/api/skills/${a1.resourceId}/update`,
        headers: { 'content-type': 'application/json' },
        payload: '{}'
      });
      expect(dupRes.statusCode).toBe(409);

      // Batch including an already-busy skill reuses its active jobId without duplicating
      const dupBatch = await server.inject({
        method: 'POST',
        url: '/api/skills/updates/batch',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ resourceIds: [a1.resourceId] })
      });
      expect(dupBatch.statusCode).toBe(200);
      expect((dupBatch.json().data.jobs as SkillUpdateJobSnapshot[])[0]?.jobId).toBe(
        batchJobs[0]?.jobId
      );

      // Release b1 and a1 so a2 starts after a1
      gates.b1Release.resolve();
      gates.a1Release.resolve();
      await vi.waitFor(() => {
        const snap = updater.getJobsSnapshot();
        expect(snap[a1.resourceId]?.status).toBe('succeeded');
        expect(snap[a2.resourceId]?.status).toBe('succeeded');
        expect(snap[b1.resourceId]?.status).toBe('succeeded');
      });
      expect(events.indexOf('done-clone:a1')).toBeLessThan(events.indexOf('start:a2'));

      // Default 3-arg registration via createSideraApp also exposes /api/skills/updates
      const defaultApp = await createTestApp([]);
      const defaultRes = await injectJson(defaultApp, 'GET', '/api/skills/updates');
      expect(defaultRes.statusCode).toBe(200);

      // POST /api/skills/import-directory updating an existing skill bumps active mounted roles
      const dirSkillPath = writeSkillDir(
        path.join(makeTempDir('sidera-c1-dir-'), 'dir-synced'),
        'dir-synced',
        'v1',
        '# v1\n'
      );
      const imp1 = await injectJson(defaultApp, 'POST', '/api/skills/import-directory', {
        directory: dirSkillPath
      });
      expect(imp1.statusCode).toBe(200);
      const dirRes = imp1.json().data.imported[0] as { resourceId: string; revision: number };
      const dirRole = await defaultApp.modules.catalog.service.createRole({
        name: 'Dir Role',
        resources: [{ resourceId: dirRes.resourceId, revision: dirRes.revision }]
      });
      writeSkillDir(dirSkillPath, 'dir-synced', 'v2', '# v2\n');
      const imp2 = await injectJson(defaultApp, 'POST', '/api/skills/import-directory', {
        directory: dirSkillPath
      });
      expect(imp2.statusCode).toBe(200);
      const dirRes2 = imp2.json().data.imported[0] as { resourceId: string; revision: number };
      const dirRoleAfter = await defaultApp.modules.catalog.service.getRole({
        roleId: dirRole.roleId
      });
      expect(dirRoleAfter.resources).toEqual([
        { resourceId: dirRes2.resourceId, revision: dirRes2.revision }
      ]);
    } finally {
      await updater.close();
      await server.close();
    }
  });

  it('C1-QA-DEF-01: guards upstream-updated github & well-known skills against false update_available and downgrade on stale host v1, then cleanly syncs genuine host v3 and import-directory overwrites', async () => {
    const home = makeTempDir('sidera-c1-r2-home-');
    const skillsRoot = path.join(home, '.agents', 'skills');
    const ghDir = writeSkillDir(path.join(skillsRoot, 'gh-docs'), 'gh-docs', 'gh v1', '# gh v1\n');
    const ghNoCommitDir = writeSkillDir(
      path.join(skillsRoot, 'gh-nocommit'),
      'gh-nocommit',
      'nc v1',
      '# nc v1\n'
    );
    const wkDir = writeSkillDir(path.join(skillsRoot, 'wk-docs'), 'wk-docs', 'wk v1', '# wk v1\n');
    const wkLockMoveDir = writeSkillDir(
      path.join(skillsRoot, 'wk-lock'),
      'wk-lock',
      'wkl v1',
      '# wkl v1\n'
    );

    const shaV1 = '1111111111111111111111111111111111111111';
    const shaV2 = '2222222222222222222222222222222222222222';
    const shaV3 = '3333333333333333333333333333333333333333';
    const shaV4 = '4444444444444444444444444444444444444444';
    const digestV1 = `sha256:${'1'.repeat(64)}`;
    const digestV3 = `sha256:${'3'.repeat(64)}`;
    const wkV2Archive = buildTarGz([
      {
        name: 'wk-docs/SKILL.md',
        content: '---\nname: wk-docs\ndescription: "wk v2"\n---\n\n# wk v2\n'
      }
    ]);
    const wkLockV2Archive = buildTarGz([
      {
        name: 'wk-lock/SKILL.md',
        content: '---\nname: wk-lock\ndescription: "wkl v2"\n---\n\n# wkl v2\n'
      }
    ]);

    const base = 'https://open.feishu.cn/lark-cli/skills/regular';
    const writeLock = (overrides: {
      ghCommit?: string;
      wkDigest?: string;
      wkLockDigest?: string;
    }) =>
      writeSkillLock(home, {
        'gh-docs': {
          sourceType: 'github',
          source: 'acme/docs',
          sourceUrl: 'https://github.com/acme/docs.git',
          skillPath: 'skills/gh-docs/SKILL.md',
          commit: overrides.ghCommit ?? shaV1
        },
        'gh-nocommit': {
          sourceType: 'github',
          source: 'acme/docs',
          sourceUrl: 'https://github.com/acme/docs.git',
          skillPath: 'skills/gh-nocommit/SKILL.md',
          skillFolderHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        },
        'wk-docs': {
          sourceType: 'well-known',
          source: 'open.feishu.cn',
          sourceBaseUrl: base,
          sourceUrl: `${base}/.well-known/agent-skills/wk-docs.tar.gz`,
          wellKnownDigest: overrides.wkDigest ?? digestV1
        },
        'wk-lock': {
          sourceType: 'well-known',
          source: 'open.feishu.cn',
          sourceBaseUrl: base,
          sourceUrl: `${base}/.well-known/agent-skills/wk-lock.tar.gz`,
          wellKnownDigest: overrides.wkLockDigest ?? digestV1
        }
      });
    writeLock({});

    let remoteGhSha = shaV2;
    let remoteWkLockDigest = wkLockV2Archive.digest;
    const runCommand = vi.fn(async (req: CommandRunRequest): Promise<CommandRunResult> => {
      const args = [...req.args];
      if (args.includes('clone')) {
        mkdirSync(args[args.length - 1]!, { recursive: true });
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (args.includes('sparse-checkout')) {
        const dir = args[args.indexOf('-C') + 1]!;
        const target = args[args.length - 1]!;
        const slug = path.basename(target);
        writeSkillDir(path.join(dir, target), slug, `${slug} v2`, `# ${slug} v2\n`);
        return { exitCode: 0, signal: null, timedOut: false, stdout: '', stderr: '' };
      }
      if (args.includes('rev-parse')) {
        return { exitCode: 0, signal: null, timedOut: false, stdout: `${remoteGhSha}\n`, stderr: '' };
      }
      throw new Error(`Unexpected command: ${args.join(' ')}`);
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/index.json')) {
        return new Response(
          JSON.stringify({
            skills: [
              { name: 'wk-docs', digest: wkV2Archive.digest, url: `${base}/.well-known/agent-skills/wk-docs.tar.gz` },
              { name: 'wk-lock', digest: remoteWkLockDigest, url: `${base}/.well-known/agent-skills/wk-lock.tar.gz` }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.endsWith('wk-docs.tar.gz')) {
        return new Response(new Uint8Array(wkV2Archive.buffer), { status: 200 });
      }
      if (url.endsWith('wk-lock.tar.gz')) {
        return new Response(new Uint8Array(wkLockV2Archive.buffer), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const workbench = await createTestApp([skillsRoot]);
    const updater = createSkillUpdater({
      catalog: workbench.modules.catalog,
      hostSkillDirectories: [{ source: 'agents', path: skillsRoot }],
      homeDir: home,
      probeGitHead: async () => remoteGhSha,
      runCommand,
      fetch: fetchMock as unknown as typeof globalThis.fetch
    });
    const server = await createRouteServer(workbench, [skillsRoot], updater, home);

    const readSkillBody = async (resourceId: string, revision: number): Promise<string> => {
      const pkg = await workbench.modules.catalog.service.readResourcePackage(
        { resourceId, revision },
        { actor: 'local-owner', action: 'manage' }
      );
      if (!('files' in pkg)) throw new Error('expected skill package');
      return pkg.files.find((f) => f.path === 'SKILL.md')!.content;
    };

    try {
      // 1) Import all v1 skills via POST /api/skills/import-host
      const disc1 = await server.inject({ method: 'GET', url: '/api/skills/host-discovered' });
      expect(disc1.statusCode).toBe(200);
      const list1 = disc1.json().data as Array<{ key: string; name: string; status: string; packageHash: string }>;
      const imp1 = await server.inject({
        method: 'POST',
        url: '/api/skills/import-host',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: list1.map((item) => item.key) })
      });
      expect(imp1.statusCode).toBe(200);
      expect(imp1.json().data.counts).toEqual({ created: 4, updated: 0, upToDate: 0 });
      const imported1 = imp1.json().data.imported as Array<{
        resourceId: string;
        name: string;
        revision: number;
      }>;
      const byName = (name: string) => imported1.find((r) => r.name === name)!;
      const gh = byName('gh-docs');
      const ghNc = byName('gh-nocommit');
      const wk = byName('wk-docs');
      const wkLock = byName('wk-lock');

      const role = await workbench.modules.catalog.service.createRole({
        name: 'Mounted Guard Role',
        resources: imported1.map((r) => ({ resourceId: r.resourceId, revision: r.revision }))
      });

      // 2) Update all 4 skills to v2 via POST /api/skills/:id/update (host remains at v1)
      for (const r of [gh, ghNc, wk, wkLock]) {
        const up = await server.inject({
          method: 'POST',
          url: `/api/skills/${r.resourceId}/update`,
          headers: { 'content-type': 'application/json' },
          payload: '{}'
        });
        expect(up.statusCode).toBe(200);
        expect((up.json().data as SkillUpdateJobSnapshot).updated).toBe(true);
      }
      const ghV2 = await workbench.modules.catalog.service.getResource({ resourceId: gh.resourceId });
      const wkV2 = await workbench.modules.catalog.service.getResource({ resourceId: wk.resourceId });
      const roleAfterV2 = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
      expect(readFileSync(path.join(ghDir, 'SKILL.md'), 'utf8')).toContain('# gh v1');
      expect(readFileSync(path.join(ghNoCommitDir, 'SKILL.md'), 'utf8')).toContain('# nc v1');
      expect(readFileSync(path.join(wkDir, 'SKILL.md'), 'utf8')).toContain('# wk v1');

      // 3) GET /api/skills/host-discovered MUST mark all untouched v1 host copies as already_up_to_date
      const disc2 = await server.inject({ method: 'GET', url: '/api/skills/host-discovered' });
      expect(disc2.statusCode).toBe(200);
      const list2 = disc2.json().data as Array<{ key: string; name: string; status: string }>;
      for (const name of ['gh-docs', 'gh-nocommit', 'wk-docs', 'wk-lock']) {
        expect(list2.find((i) => i.name === name)?.status, name).toBe('already_up_to_date');
      }

      // 4) Explicitly calling POST /api/skills/import-host with stale v1 keys MUST NOT downgrade v2 -> v1
      const impStale = await server.inject({
        method: 'POST',
        url: '/api/skills/import-host',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ keys: list2.map((i) => i.key) })
      });
      expect(impStale.statusCode).toBe(200);
      expect(impStale.json().data.counts).toEqual({ created: 0, updated: 0, upToDate: 4 });
      const ghStillV2 = await workbench.modules.catalog.service.getResource({ resourceId: gh.resourceId });
      const wkStillV2 = await workbench.modules.catalog.service.getResource({ resourceId: wk.resourceId });
      expect(ghStillV2.revision).toBe(ghV2.revision);
      expect(wkStillV2.revision).toBe(wkV2.revision);
      expect(await readSkillBody(gh.resourceId, ghStillV2.revision)).toContain('# gh-docs v2');
      expect(await readSkillBody(wk.resourceId, wkStillV2.revision)).toContain('# wk v2');
      const roleStillV2 = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
      expect(roleStillV2.revision).toBe(roleAfterV2.revision);

      // 4b) Default process.env.HOME path (no explicit homeDir option) also guards properly
      const prevHome = process.env.HOME;
      process.env.HOME = home;
      const defaultServer = Fastify();
      registerSkillImportRoutes(defaultServer, workbench.modules.catalog, [skillsRoot]);
      await defaultServer.ready();
      try {
        const defaultDisc = await defaultServer.inject({ method: 'GET', url: '/api/skills/host-discovered' });
        const defaultList = defaultDisc.json().data as Array<{ name: string; status: string }>;
        expect(defaultList.find((i) => i.name === 'wk-docs')?.status).toBe('already_up_to_date');
      } finally {
        await defaultServer.close();
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }

      // 5) Genuine host v3 updates:
      // - gh-docs: npx skills update advances both files AND lock.commit to shaV3
      // - wk-docs: manual edit advances files to v3 while lock.wellKnownDigest stays digestV1
      // - wk-lock: npx skills update advances both files AND lock.wellKnownDigest to digestV3
      writeSkillDir(ghDir, 'gh-docs', 'gh v3', '# gh v3\n');
      writeSkillDir(wkDir, 'wk-docs', 'wk v3 manual', '# wk v3 manual\n');
      writeSkillDir(wkLockMoveDir, 'wk-lock', 'wkl v3', '# wkl v3\n');
      writeLock({ ghCommit: shaV3, wkDigest: digestV1, wkLockDigest: digestV3 });

      const disc3 = await server.inject({ method: 'GET', url: '/api/skills/host-discovered' });
      const list3 = disc3.json().data as Array<{ key: string; name: string; status: string; packageHash: string }>;
      expect(list3.find((i) => i.name === 'gh-docs')?.status).toBe('update_available');
      expect(list3.find((i) => i.name === 'wk-docs')?.status).toBe('update_available');
      expect(list3.find((i) => i.name === 'wk-lock')?.status).toBe('update_available');
      expect(list3.find((i) => i.name === 'gh-nocommit')?.status).toBe('already_up_to_date');

      const impV3 = await server.inject({
        method: 'POST',
        url: '/api/skills/import-host',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({
          keys: ['gh-docs', 'wk-docs', 'wk-lock'].map(
            (name) => list3.find((i) => i.name === name)!.key
          )
        })
      });
      expect(impV3.statusCode).toBe(200);
      expect(impV3.json().data.counts).toEqual({ created: 0, updated: 3, upToDate: 0 });

      const ghV3 = await workbench.modules.catalog.service.getResource({ resourceId: gh.resourceId });
      const wkV3 = await workbench.modules.catalog.service.getResource({ resourceId: wk.resourceId });
      const wkLockV3 = await workbench.modules.catalog.service.getResource({ resourceId: wkLock.resourceId });
      const ghV3Hash = list3.find((i) => i.name === 'gh-docs')!.packageHash;
      const wkV3Hash = list3.find((i) => i.name === 'wk-docs')!.packageHash;
      const wkLockV3Hash = list3.find((i) => i.name === 'wk-lock')!.packageHash;

      expect(await readSkillBody(gh.resourceId, ghV3.revision)).toContain('# gh v3');
      expect(ghV3.configuration.upstreamCommit).toBe(shaV3);
      expect(ghV3.configuration.importedHostPackageHash).toBe(ghV3Hash);
      expect(ghV3.configuration.packageHash).toBe(ghV3Hash);

      expect(await readSkillBody(wk.resourceId, wkV3.revision)).toContain('# wk v3 manual');
      // Manual edit without lockfile bump MUST clear stale v2 wellKnownDigest
      expect(wkV3.configuration.wellKnownDigest).toBeUndefined();
      expect(wkV3.configuration.importedHostPackageHash).toBe(wkV3Hash);
      expect(wkV3.configuration.packageHash).toBe(wkV3Hash);

      expect(wkLockV3.configuration.wellKnownDigest).toBe(digestV3);
      expect(wkLockV3.configuration.importedHostPackageHash).toBe(wkLockV3Hash);

      // Mounted role advanced to the new v3 revisions
      const roleAfterV3 = await workbench.modules.catalog.service.getRole({ roleId: role.roleId });
      expect(roleAfterV3.resources).toEqual(
        expect.arrayContaining([
          { resourceId: gh.resourceId, revision: ghV3.revision },
          { resourceId: wk.resourceId, revision: wkV3.revision },
          { resourceId: wkLock.resourceId, revision: wkLockV3.revision }
        ])
      );

      // GET /api/skills/updates?refresh=1 accurately reflects synced/cleared metadata
      remoteGhSha = shaV4;
      remoteWkLockDigest = digestV3;
      const updatesAfterV3 = await server.inject({
        method: 'GET',
        url: '/api/skills/updates?refresh=1'
      });
      const uItems = (updatesAfterV3.json().data as SkillUpdatesListResult).items;
      expect(uItems[gh.resourceId]).toMatchObject({
        status: 'update_available',
        installedVersion: shaV3.slice(0, 7),
        latestVersion: shaV4.slice(0, 7)
      });
      expect(uItems[wk.resourceId]).toMatchObject({
        status: 'update_available',
        installedVersion: digestV1.slice(0, 15)
      });
      expect(uItems[wkLock.resourceId]).toMatchObject({
        status: 'up_to_date',
        installedVersion: digestV3.slice(0, 15)
      });

      // 6) Explicit import-directory overwrite clears stale upstreamCommit
      const customDir = writeSkillDir(
        path.join(makeTempDir('sidera-c1-r2-dir-'), 'gh-docs'),
        'gh-docs',
        'gh custom dir',
        '# gh custom dir\n'
      );
      const dirImp = await server.inject({
        method: 'POST',
        url: '/api/skills/import-directory',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ directory: customDir })
      });
      expect(dirImp.statusCode).toBe(200);
      const ghCustom = await workbench.modules.catalog.service.getResource({ resourceId: gh.resourceId });
      expect(ghCustom.configuration.upstreamCommit).toBeUndefined();
      expect(await readSkillBody(gh.resourceId, ghCustom.revision)).toContain('# gh custom dir');
    } finally {
      await updater.close();
      await server.close();
    }
  });
});

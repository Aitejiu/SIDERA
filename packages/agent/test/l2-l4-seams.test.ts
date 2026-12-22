import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentNotFoundError,
  AgentRevisionConflictError,
  AgentValidationError,
  createAgentWorkspace,
  createAskUserPlugin,
  createFakeRuntime,
  createMcpRegistry,
  createProfileRegistry,
  createSkillRegistry,
  type AgentSessionEvent,
  type RuntimePort
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, base));
    } else {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function mcpCall(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ readonly status: number; readonly text: string; readonly isError: boolean }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  });
  const json = (await response.json()) as Record<string, any>;
  return {
    status: response.status,
    text: json?.result?.content?.[0]?.text ?? '',
    isError: json?.result?.isError === true
  };
}

function parseHttpServerConfig(server: {
  readonly transport: string;
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
}): { readonly url: string; readonly token: string } {
  expect(server.transport).toBe('http');
  expect(server.url).toBeTruthy();
  const auth = server.headers?.Authorization;
  expect(auth).toMatch(/^Bearer [0-9a-f]+$/);
  return { url: server.url!, token: auth!.slice('Bearer '.length) };
}

const SKILL_MD = `---
name: Demo Skill
description: Demo skill for seam tests
---
Body line
`;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('L2 asset archives, optimistic locking, skill package reads, and profile preferences', () => {
  it('supports skill managed + external archives, revision CAS, filtered listing, pure package reads/hash, and meta cleanup', () => {
    const dataDir = makeTempDir('sdr-l2-seam-skills-');
    const skills = createSkillRegistry(dataDir);

    const first = skills.upsertSkill({
      slug: 'demo',
      files: {
        'SKILL.md': SKILL_MD,
        'docs/note.txt': 'hello skill'
      },
      metadata: { tag: 'v1' }
    });
    expect(first).toMatchObject({
      slug: 'demo',
      source: 'managed',
      archived: false,
      revision: 1,
      metadata: { tag: 'v1' }
    });
    expect(first.registeredAt).toBeTruthy();
    expect(first.updatedAt).toBeTruthy();

    const second = skills.upsertSkill(
      {
        slug: 'demo',
        files: {
          'SKILL.md': SKILL_MD,
          'docs/note.txt': 'hello skill v2'
        }
      },
      { expectedRevision: 1 }
    );
    expect(second.revision).toBe(2);
    expect(second.metadata).toEqual({ tag: 'v1' });

    expect(() =>
      skills.upsertSkill({ slug: 'demo', files: { 'SKILL.md': SKILL_MD } }, { expectedRevision: 1 })
    ).toThrow(AgentRevisionConflictError);
    try {
      skills.upsertSkill(
        { slug: 'demo', files: { 'SKILL.md': SKILL_MD } },
        { expectedRevision: 1 }
      );
    } catch (err) {
      expect(err).toBeInstanceOf(AgentRevisionConflictError);
      expect(err).toMatchObject({
        entity: 'skill',
        id: 'demo',
        expectedRevision: 1,
        actualRevision: 2
      });
    }

    const archived = skills.setArchived('demo', true, { expectedRevision: 2 });
    expect(archived).toMatchObject({ slug: 'demo', archived: true, revision: 3 });
    expect(skills.listSkills({ includeArchived: false })).toHaveLength(0);
    expect(skills.listSkills().map((entry) => entry.slug)).toEqual(['demo']);
    expect(skills.listSkills({ includeArchived: true })).toHaveLength(1);

    const metadataUpdated = skills.updateSkillMetadata(
      'demo',
      { metadata: { tag: 'v2' } },
      { expectedRevision: 3 }
    );
    expect(metadataUpdated).toMatchObject({
      slug: 'demo',
      archived: true,
      revision: 4,
      metadata: { tag: 'v2' }
    });

    // Package reads are sorted and deterministic; no metadata files pollute the managed skill dir.
    const files = skills.readSkillFiles('demo');
    expect(Object.keys(files)).toEqual(['SKILL.md', 'docs/note.txt']);
    expect(Buffer.from(files['docs/note.txt']!).toString('utf8')).toBe('hello skill v2');
    expect(listFilesRecursive(path.join(dataDir, 'skills', 'demo'))).toEqual([
      'SKILL.md',
      'docs/note.txt'
    ]);
    const hashA = skills.computePackageHash('demo');
    const hashB = skills.computePackageHash('demo');
    expect(hashA).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashA).toBe(hashB);

    // External skill registration persists metadata in skills-index.json, not inside the source directory.
    const externalDir = makeTempDir('sdr-l2-seam-ext-');
    writeFile(path.join(externalDir, 'SKILL.md'), SKILL_MD.replace('Demo Skill', 'External Skill'));
    writeFile(path.join(externalDir, 'extra.txt'), 'external payload');
    const external = skills.registerSkillDirectory(externalDir, 'ext-skill', {
      metadata: { origin: 'host' }
    });
    expect(external).toMatchObject({
      slug: 'ext-skill',
      source: 'external',
      archived: false,
      revision: 1,
      metadata: { origin: 'host' }
    });
    expect(listFilesRecursive(externalDir)).toEqual(['SKILL.md', 'extra.txt']);
    expect(Object.keys(skills.readSkillFiles('ext-skill'))).toEqual(['SKILL.md', 'extra.txt']);
    expect(skills.computePackageHash('ext-skill')).toMatch(/^sha256:[0-9a-f]{64}$/);

    const extArchived = skills.setArchived('ext-skill', true, { expectedRevision: 1 });
    expect(extArchived).toMatchObject({ slug: 'ext-skill', archived: true, revision: 2 });
    expect(() => skills.setArchived('ext-skill', false, { expectedRevision: 1 })).toThrow(
      AgentRevisionConflictError
    );

    // Reload from disk verifies both meta and external entry survive restart.
    const reloaded = createSkillRegistry(dataDir);
    expect(reloaded.getSkill('demo')).toMatchObject({
      archived: true,
      revision: 4,
      metadata: { tag: 'v2' }
    });
    expect(reloaded.getSkill('ext-skill')).toMatchObject({
      archived: true,
      revision: 2,
      metadata: { origin: 'host' }
    });
    expect(reloaded.listSkills({ includeArchived: false })).toHaveLength(0);

    expect(reloaded.removeSkill('demo')).toBe(true);
    const index = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'skills-index.json'), 'utf8')
    ) as { entries?: Record<string, unknown>; meta?: Record<string, unknown> };
    expect(index.entries?.['demo']).toBeUndefined();
    expect(index.meta?.['demo']).toBeUndefined();
    expect(() => reloaded.readSkillFiles('demo')).toThrow(AgentNotFoundError);
    expect(() => reloaded.computePackageHash('demo')).toThrow(AgentNotFoundError);

    // Absent records use expectedRevision 0 as the baseline.
    expect(() =>
      reloaded.upsertSkill(
        { slug: 'fresh-skill', files: { 'SKILL.md': SKILL_MD } },
        { expectedRevision: 1 }
      )
    ).toThrow(AgentRevisionConflictError);
    const freshSkill = reloaded.upsertSkill(
      { slug: 'fresh-skill', files: { 'SKILL.md': SKILL_MD } },
      { expectedRevision: 0 }
    );
    expect(freshSkill.revision).toBe(1);
  });

  it('rejects symlinked external skill roots in readSkillFiles and computePackageHash', () => {
    const dataDir = makeTempDir('sdr-l2-cr04-skills-');
    const skills = createSkillRegistry(dataDir);
    const externalDir = makeTempDir('sdr-l2-cr04-ext-');
    writeFile(path.join(externalDir, 'SKILL.md'), SKILL_MD);
    const external = skills.registerSkillDirectory(externalDir, 'sym-skill');
    expect(external.slug).toBe('sym-skill');

    const replacementDir = makeTempDir('sdr-l2-cr04-replacement-');
    writeFile(path.join(replacementDir, 'SKILL.md'), SKILL_MD);
    fs.rmSync(externalDir, { recursive: true, force: true });
    fs.symlinkSync(replacementDir, externalDir, 'dir');

    expect(() => skills.readSkillFiles('sym-skill')).toThrow(AgentValidationError);
    expect(() => skills.computePackageHash('sym-skill')).toThrow(AgentValidationError);
  });

  it('supports MCP server archives, revision CAS, filtered listing, and metadata persistence', () => {
    const dataDir = makeTempDir('sdr-l2-seam-mcps-');
    const mcps = createMcpRegistry(dataDir);

    const first = mcps.upsertServer({
      name: 'local',
      transport: 'stdio',
      command: 'echo',
      args: ['hello'],
      metadata: { team: 'core' }
    });
    expect(first).toMatchObject({
      name: 'local',
      archived: false,
      revision: 1,
      metadata: { team: 'core' }
    });

    const second = mcps.upsertServer(
      {
        name: 'local',
        transport: 'stdio',
        command: 'echo-v2'
      },
      { expectedRevision: 1 }
    );
    expect(second).toMatchObject({
      name: 'local',
      command: 'echo-v2',
      archived: false,
      revision: 2,
      metadata: { team: 'core' }
    });

    expect(() =>
      mcps.upsertServer(
        { name: 'local', transport: 'stdio', command: 'echo' },
        { expectedRevision: 1 }
      )
    ).toThrow(AgentRevisionConflictError);

    const archived = mcps.setArchived('local', true, { expectedRevision: 2 });
    expect(archived).toMatchObject({ name: 'local', archived: true, revision: 3 });
    expect(() => mcps.setArchived('local', false, { expectedRevision: 2 })).toThrow(
      AgentRevisionConflictError
    );

    mcps.upsertServer({ name: 'other', transport: 'http', url: 'https://example.test/mcp' });
    expect(mcps.listServers({ includeArchived: false }).map((s) => s.name)).toEqual(['other']);
    expect(mcps.listServers().map((s) => s.name)).toEqual(['local', 'other']);
    expect(mcps.listServers({ includeArchived: true }).map((s) => s.name)).toEqual([
      'local',
      'other'
    ]);

    const reloaded = createMcpRegistry(dataDir);
    expect(reloaded.getServer('local')).toMatchObject({
      archived: true,
      revision: 3,
      metadata: { team: 'core' }
    });

    expect(() =>
      reloaded.upsertServer(
        { name: 'fresh-mcp', transport: 'stdio', command: 'echo' },
        { expectedRevision: 1 }
      )
    ).toThrow(AgentRevisionConflictError);
    const freshMcp = reloaded.upsertServer(
      { name: 'fresh-mcp', transport: 'stdio', command: 'echo' },
      { expectedRevision: 0 }
    );
    expect(freshMcp.revision).toBe(1);
  });

  it('supports profile archives, revision CAS, preset archiving, and applies preferred provider/effort/metadata to new sessions', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-profiles-');
    const profiles = createProfileRegistry(dataDir);

    const created = profiles.upsertProfile({
      id: 'pref',
      name: 'Preference Profile',
      description: 'Profile with full preferences',
      preferredRuntimeId: 'claude',
      preferredProviderId: 'anthropic',
      preferredEffort: 'high',
      skillSlugs: [],
      mcpServerNames: [],
      metadata: { lobe: 'strategic' }
    });
    expect(created).toMatchObject({
      id: 'pref',
      archived: false,
      revision: 1,
      preferredProviderId: 'anthropic',
      preferredEffort: 'high',
      metadata: { lobe: 'strategic' }
    });

    const updated = profiles.upsertProfile(
      {
        ...created,
        preferredEffort: 'medium'
      },
      { expectedRevision: 1 }
    );
    expect(updated).toMatchObject({ revision: 2, preferredEffort: 'medium' });
    expect(() =>
      profiles.upsertProfile({ ...created }, { expectedRevision: 1 })
    ).toThrow(AgentRevisionConflictError);

    const archived = profiles.setArchived('pref', true, { expectedRevision: 2 });
    expect(archived).toMatchObject({ id: 'pref', archived: true, revision: 3 });
    expect(profiles.listProfiles({ includeArchived: false }).some((p) => p.id === 'pref')).toBe(
      false
    );
    expect(profiles.listProfiles().some((p) => p.id === 'pref')).toBe(true);

    const presetArchived = profiles.setArchived('reviewer', true);
    expect(presetArchived).toMatchObject({
      id: 'reviewer',
      archived: true,
      revision: 2
    });
    expect(profiles.listProfiles({ includeArchived: false }).some((p) => p.id === 'reviewer')).toBe(
      false
    );
    expect(profiles.getProfile('reviewer')).toMatchObject({ archived: true, revision: 2 });
    expect(() => profiles.setArchived('does-not-exist', true)).toThrow(AgentNotFoundError);

    expect(() =>
      profiles.upsertProfile(
        {
          id: 'fresh-profile',
          name: 'Fresh',
          description: 'Missing target profile',
          skillSlugs: [],
          mcpServerNames: []
        },
        { expectedRevision: 1 }
      )
    ).toThrow(AgentRevisionConflictError);
    const freshProfile = profiles.upsertProfile(
      {
        id: 'fresh-profile',
        name: 'Fresh',
        description: 'Missing target profile',
        skillSlugs: [],
        mcpServerNames: []
      },
      { expectedRevision: 0 }
    );
    expect(freshProfile.revision).toBe(1);

    // First custom upsert of a built-in preset baselines existing preset revision 1 -> 2.
    const presetUpsert = profiles.upsertProfile({
      id: 'architect',
      name: 'Architect Override',
      description: 'Override builtin preset',
      skillSlugs: [],
      mcpServerNames: []
    });
    expect(presetUpsert.revision).toBe(2);

    // Active profile (non-archived) feeds new session defaults.
    profiles.upsertProfile({
      id: 'active-pref',
      name: 'Active Preference Profile',
      description: 'Preferred provider and effort for session defaults',
      preferredRuntimeId: 'claude',
      preferredProviderId: 'openai',
      preferredEffort: 'max',
      skillSlugs: [],
      mcpServerNames: [],
      metadata: { preset: 'active' }
    });

    const fake = createFakeRuntime();
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false
    });
    const session = await workspace.openSession({
      cwd: makeTempDir('sdr-l2-seam-profile-cwd-'),
      profileId: 'active-pref'
    });
    expect(session.state.providerId).toBe('openai');
    expect(session.state.effort).toBe('max');
    expect(session.state.metadata).toEqual({ preset: 'active' });
    expect(session.state.title).toBe('');
    expect(session.state.archived).toBe(false);
    expect(session.state.pinnedAt).toBeNull();
    expect(session.state.permissionMode).toBeNull();
    expect(session.state.queuePaused).toBe(false);
    expect(session.state.revision).toBe(1);
    await session.dispose();
    await workspace.dispose();
  });
});

describe('L2 session metadata/settings/cwd/queue controls, rich ledger, and host ask-user', () => {
  it('updates metadata/settings/cwd with CAS and safe runtime rebind, and restores persisted state on cold start', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-session-');
    const cwd = makeTempDir('sdr-l2-seam-cwd-');
    const cwd2 = makeTempDir('sdr-l2-seam-cwd2-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'hello', replyText: 'hello one' },
        { matchText: 'hello', replyText: 'hello two' },
        { matchText: 'hello', replyText: 'hello three' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({
      cwd,
      runtimeId: 'claude',
      providerId: 'anthropic',
      title: 'initial title',
      metadata: { seed: 1 }
    });
    const events: AgentSessionEvent[] = [];
    session.events((event) => events.push(event));

    expect(session.state).toMatchObject({
      providerId: 'anthropic',
      title: 'initial title',
      archived: false,
      pinnedAt: null,
      permissionMode: null,
      queuePaused: false,
      revision: 1,
      metadata: { seed: 1 }
    });

    await session.send('hello');
    expect(fake.getOpenedSessions()).toHaveLength(1);
    const firstOpen = fake.getLastOpenedSession('claude')!;
    expect(firstOpen.options.userQuestions).toBe('host');
    expect(firstOpen.options.providerId).toBe('anthropic');

    const renamed = await session.updateMetadata({
      title: 'renamed title',
      pinnedAt: '2026-12-22T00:00:00.000Z',
      archived: false,
      metadata: { extra: 2 }
    });
    expect(renamed).toMatchObject({
      title: 'renamed title',
      pinnedAt: '2026-12-22T00:00:00.000Z',
      revision: 2,
      metadata: { seed: 1, extra: 2 }
    });
    expect(
      events.some(
        (event) =>
          event.kind === 'session_updated' && event.state.title === 'renamed title'
      )
    ).toBe(true);
    const snapshot = session.state;
    (snapshot.metadata as Record<string, unknown>).injected = true;
    expect(session.state.metadata).toEqual({ seed: 1, extra: 2 });

    const replacedMeta = await session.updateMetadata(
      { metadata: { only: true } },
      { expectedRevision: 2, mergeMetadata: false }
    );
    expect(replacedMeta).toMatchObject({ revision: 3, metadata: { only: true } });
    await expect(
      session.updateMetadata({ title: 'stale' }, { expectedRevision: 2 })
    ).rejects.toThrow(AgentRevisionConflictError);

    const settings = await session.updateSettings(
      { model: 'model-x', effort: 'high', permissionMode: 'read-only' },
      { expectedRevision: 3 }
    );
    expect(settings).toMatchObject({
      model: 'model-x',
      effort: 'high',
      permissionMode: 'read-only',
      revision: 4
    });
    expect(fake.getActiveSessionCount()).toBe(0);

    await session.send('hello');
    expect(fake.getOpenedSessions()).toHaveLength(2);
    const secondOpen = fake.getLastOpenedSession('claude')!;
    expect(secondOpen.options).toMatchObject({
      model: 'model-x',
      effort: 'high',
      permissions: { mode: 'read-only' },
      resume: firstOpen.sessionId
    });

    const moved = await session.setCwd(cwd2, { expectedRevision: 4 });
    expect(moved).toMatchObject({ cwd: path.resolve(cwd2), revision: 5 });
    expect(fake.getActiveSessionCount()).toBe(0);
    await expect(session.setCwd('   ')).rejects.toThrow(AgentValidationError);
    await expect(session.setCwd('/bad\0path')).rejects.toThrow(AgentValidationError);
    await expect(session.setCwd(cwd2, { expectedRevision: 4 })).rejects.toThrow(
      AgentRevisionConflictError
    );

    await session.send('hello');
    const thirdOpen = fake.getLastOpenedSession('claude')!;
    expect(thirdOpen.options.cwd).toBe(path.resolve(cwd2));
    expect(thirdOpen.options.resume).toBe(secondOpen.sessionId);

    const sessionId = session.id;
    await session.dispose();
    await workspace.dispose();

    const fake2 = createFakeRuntime();
    const workspace2 = createAgentWorkspace({ dataDir, runtime: fake2, handoff: false });
    const restored = await workspace2.openSession({ sessionId });
    expect(restored.state).toMatchObject({
      title: 'renamed title',
      metadata: { only: true },
      model: 'model-x',
      effort: 'high',
      permissionMode: 'read-only',
      cwd: path.resolve(cwd2),
      providerId: 'anthropic',
      pinnedAt: '2026-12-22T00:00:00.000Z',
      revision: 5
    });
    await restored.dispose();
    await workspace2.dispose();
  });

  it('pauses queue without accidental drain, updates queued inputs in place preserving order, and drains after resume', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-queue-');
    const cwd = makeTempDir('sdr-l2-seam-queue-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'active-turn', barrierId: 'gate-active', replyText: 'active reply' },
        { matchText: 'queued-a', replyText: 'qa reply' },
        { matchText: 'queued-b', replyText: 'qb reply' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const queueEvents: boolean[] = [];
    session.events((event) => {
      if (event.kind === 'queue_updated') {
        queueEvents.push(event.queuePaused === true);
      }
    });

    const activePromise = session.send('active-turn');
    await fake.waitForBarrier('gate-active');
    const activeFakeSessionId = fake.getLastOpenedSession('claude')!.sessionId;

    // updateMetadata is safe while a turn is active.
    const runningMetadata = await session.updateMetadata({ title: 'while running' });
    expect(runningMetadata.title).toBe('while running');

    const pausedState = await session.setQueuePaused(true);
    expect(pausedState.queuePaused).toBe(true);
    expect(queueEvents.at(-1)).toBe(true);

    const enqueued1 = await session.enqueue('queued-a');
    const enqueued2 = await session.enqueue('queued-b', {
      images: [{ path: '/tmp/img.png' }]
    });
    expect(session.state.queuePaused).toBe(true);

    const edited = await session.updateQueuedInput(enqueued1.queueId, {
      text: 'queued-a-edited'
    });
    expect(edited).toMatchObject({
      queueId: enqueued1.queueId,
      enqueuedAt: enqueued1.enqueuedAt,
      text: 'queued-a-edited'
    });
    expect(await session.updateQueuedInput('missing-queue-id', { text: 'x' })).toBeNull();
    expect(session.state.queuedInputs.map((entry) => entry.queueId)).toEqual([
      enqueued1.queueId,
      enqueued2.queueId
    ]);
    expect(session.state.queuedInputs[0]?.text).toBe('queued-a-edited');
    expect(session.state.queuedInputs[1]?.images).toEqual([{ path: '/tmp/img.png' }]);

    fake.releaseBarrier('gate-active');
    await activePromise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(session.state.turnCount).toBe(1);
    expect(
      fake.getPrompts(activeFakeSessionId).some((prompt) => prompt.includes('queued-a'))
    ).toBe(false);
    expect(session.state.queuePaused).toBe(true);

    await session.setQueuePaused(false);
    await waitFor(() => session.state.turnCount === 3);
    const prompts = fake.getPrompts(activeFakeSessionId);
    expect(prompts).toContain('queued-a-edited');
    expect(prompts).toContain('queued-b');
    expect(session.state.queuedInputs).toHaveLength(0);
    expect(session.state.queuePaused).toBe(false);

    // Interrupt persists queuePaused: true synchronously into session state.
    fake.pushTurn({ matchText: 'interrupt-me', barrierId: 'gate-int', replyText: 'never' });
    const interruptedPromise = session.send('interrupt-me');
    await fake.waitForBarrier('gate-int');
    const interruptOutcome = await session.interrupt();
    expect(interruptOutcome.accepted).toBe(true);
    expect(session.state.queuePaused).toBe(true);
    await interruptedPromise;
    expect(session.state.queuePaused).toBe(true);

    await session.dispose();
    await workspace.dispose();
  });

  it('persists reasoningText, providerId, outcome, errorMessage, tool input, and fileChanges in the authoritative ledger', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-ledger-');
    const cwd = makeTempDir('sdr-l2-seam-ledger-cwd-');
    const base = createFakeRuntime({
      turns: [
        {
          matchText: 'rich turn',
          replyText: 'rich answer',
          toolCalls: [
            {
              callId: 'edit-1',
              toolName: 'edit_file',
              input: { path: 'src/x.ts', patch: 'diff' },
              outputText: 'applied',
              fileChanges: [{ path: 'src/x.ts', kind: 'modify' }]
            }
          ]
        },
        {
          matchText: 'failed turn',
          outcome: 'failed',
          errorMessage: 'synthetic failure',
          failureClass: 'synthetic',
          replyText: 'partial'
        }
      ]
    });
    let turnOpenCount = 0;
    const runtime: RuntimePort = {
      ...base,
      async openSession(options) {
        turnOpenCount += 1;
        const session = await base.openSession(options);
        const originalEvents = session.events.bind(session);
        return {
          ...session,
          events(observer, eventOptions) {
            return originalEvents((event) => {
              observer(event);
              if (event.kind === 'turn_started') {
                observer({
                  seq: event.seq + 0.5,
                  kind: 'reasoning_delta',
                  text: 'thinking-1 ',
                  agentPath: []
                });
                observer({
                  seq: event.seq + 0.75,
                  kind: 'reasoning_delta',
                  text: 'thinking-2',
                  agentPath: []
                });
              }
            }, eventOptions);
          }
        };
      }
    };
    const workspace = createAgentWorkspace({ dataDir, runtime, handoff: false });
    const session = await workspace.openSession({
      cwd,
      runtimeId: 'claude',
      providerId: 'anthropic'
    });

    const rich = await session.send('rich turn');
    expect(turnOpenCount).toBe(1);
    expect(rich.providerId).toBe('anthropic');
    expect(rich.reasoningText).toBe('thinking-1 thinking-2');
    expect(rich.outcome).toBe('completed');
    expect(rich.toolSummaries).toHaveLength(1);
    expect(rich.toolSummaries[0]).toMatchObject({
      callId: 'edit-1',
      toolName: 'edit_file',
      input: { path: 'src/x.ts', patch: 'diff' },
      fileChanges: [{ path: 'src/x.ts', kind: 'modify' }]
    });
    expect(rich.ledgerEntry).toMatchObject({
      providerId: 'anthropic',
      reasoningText: 'thinking-1 thinking-2',
      outcome: 'completed'
    });

    const failed = await session.send('failed turn');
    expect(failed.outcome).toBe('failed');
    expect(failed.errorMessage).toBe('synthetic failure');
    expect(failed.ledgerEntry).toMatchObject({
      providerId: 'anthropic',
      reasoningText: 'thinking-1 thinking-2',
      outcome: 'failed',
      errorMessage: 'synthetic failure'
    });

    const entries = await session.readLedger();
    const completedEntries = entries.filter(
      (entry): entry is Extract<(typeof entries)[number], { kind: 'turn_completed' }> =>
        entry.kind === 'turn_completed'
    );
    expect(completedEntries).toHaveLength(2);
    expect(completedEntries[0]).toMatchObject({
      providerId: 'anthropic',
      reasoningText: 'thinking-1 thinking-2',
      outcome: 'completed',
      toolSummaries: [
        expect.objectContaining({
          input: { path: 'src/x.ts', patch: 'diff' },
          fileChanges: [{ path: 'src/x.ts', kind: 'modify' }]
        })
      ]
    });
    expect(completedEntries[1]).toMatchObject({
      providerId: 'anthropic',
      reasoningText: 'thinking-1 thinking-2',
      outcome: 'failed',
      errorMessage: 'synthetic failure'
    });

    const ledgerFile = path.join(dataDir, 'sessions', session.id, 'ledger.jsonl');
    const rawLedger = fs.readFileSync(ledgerFile, 'utf8');
    expect(rawLedger).toContain('thinking-1 thinking-2');
    expect(rawLedger).toContain('"providerId":"anthropic"');
    expect(rawLedger).toContain('"errorMessage":"synthetic failure"');
    expect(rawLedger).toContain('"fileChanges":[{"path":"src/x.ts","kind":"modify"}]');

    await session.dispose();
    await workspace.dispose();
  });

  it('closes the ask_user MCP loop with zero external broker through listPendingQuestions/replyUserQuestion', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-ask-mcp-');
    const cwd = makeTempDir('sdr-l2-seam-ask-mcp-cwd-');
    const fake = createFakeRuntime({
      turns: [{ matchText: 'mount', replyText: 'mounted' }]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createAskUserPlugin({ timeoutMs: 5_000 })]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const events: AgentSessionEvent[] = [];
    session.events((event) => events.push(event));

    await session.send('mount');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    const askConfig = claudeOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ask_user'
    );
    expect(askConfig).toBeDefined();
    const server = parseHttpServerConfig(askConfig!);

    const callPromise = mcpCall(server.url, server.token, 'ask_user', {
      questions: [{ id: 'q1', question: 'Choose one?', options: ['Option A', 'Option B'] }]
    });
    await waitFor(() => session.listPendingQuestions().length === 1);
    const pending = session.listPendingQuestions()[0]!;
    expect(pending).toMatchObject({
      sessionId: session.id,
      source: 'mcp',
      questions: [{ id: 'q1', question: 'Choose one?', options: ['Option A', 'Option B'] }]
    });
    expect(
      events.some(
        (event) => event.kind === 'user_question' && event.requestId === pending.requestId
      )
    ).toBe(true);

    expect(await session.replyUserQuestion(pending.requestId, { q1: 'Option B' })).toBe(true);
    expect(session.listPendingQuestions()).toHaveLength(0);
    expect(
      events.some(
        (event) =>
          event.kind === 'user_question_resolved' && event.requestId === pending.requestId
      )
    ).toBe(true);
    const call = await callPromise;
    expect(call.status).toBe(200);
    expect(call.isError).toBe(false);
    expect(call.text).toContain('Option B');
    expect(await session.replyUserQuestion('unknown-request', { q1: 'Option A' })).toBe(false);

    await session.dispose();
    await workspace.dispose();
  });

  it('closes native user_question events via replyUserQuestion and clears residual native questions at turn end', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-ask-native-');
    const cwd = makeTempDir('sdr-l2-seam-ask-native-cwd-');
    const fake = createFakeRuntime({
      turns: [
        {
          matchText: 'native question',
          replyText: 'native answered',
          userQuestions: [
            {
              requestId: 'native-req-1',
              questions: [
                {
                  id: 'nq1',
                  question: 'Proceed?',
                  options: [{ label: 'Yes' }, { label: 'No' }],
                  multiSelect: false
                }
              ]
            }
          ]
        },
        {
          matchText: 'unanswered question',
          replyText: 'turn ended',
          userQuestions: [
            {
              requestId: 'native-req-2',
              questions: [{ id: 'nq2', question: 'Never answered?' }]
            }
          ]
        }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const events: AgentSessionEvent[] = [];
    session.events((event) => events.push(event));

    let replyPromise: Promise<boolean> | null = null;
    let observedPendingSource: string | undefined;
    let observedOptions: readonly string[] | undefined;
    session.events((event) => {
      if (event.kind === 'user_question' && event.requestId === 'native-req-1') {
        const pending = session.listPendingQuestions()[0];
        observedPendingSource = pending?.source;
        observedOptions = pending?.questions[0]?.options;
        replyPromise = session.replyUserQuestion(event.requestId, { nq1: 'Yes' });
      }
    });

    const result = await session.send('native question');
    expect(result.assistantText).toBe('native answered');
    expect(observedPendingSource).toBe('native');
    expect(observedOptions).toEqual(['Yes', 'No']);
    expect(await replyPromise).toBe(true);
    const nativeFakeSessionId = fake.getLastOpenedSession('claude')!.sessionId;
    expect(fake.getAnsweredQuestions(nativeFakeSessionId)).toEqual([
      {
        sessionId: nativeFakeSessionId,
        requestId: 'native-req-1',
        answers: { nq1: 'Yes' }
      }
    ]);
    expect(
      events.some(
        (event) => event.kind === 'user_question_resolved' && event.requestId === 'native-req-1'
      )
    ).toBe(true);
    expect(session.listPendingQuestions()).toHaveLength(0);

    await session.send('unanswered question');
    expect(session.listPendingQuestions()).toHaveLength(0);
    expect(await session.replyUserQuestion('native-req-2', { nq2: 'late' })).toBe(false);

    await session.dispose();
    await workspace.dispose();
  });

  it('strips userQuestions and retries once when openSession rejects RuntimeUnsupportedOptionError userQuestions', async () => {
    const dataDir = makeTempDir('sdr-l2-seam-uq-fallback-');
    const cwd = makeTempDir('sdr-l2-seam-uq-fallback-cwd-');
    const base = createFakeRuntime({
      turns: [
        { matchText: 'hello', replyText: 'hi' },
        { matchText: 'hello', replyText: 'hi again' }
      ]
    });
    let openAttempts = 0;
    const runtime: RuntimePort = {
      ...base,
      async openSession(options) {
        openAttempts += 1;
        if (options.userQuestions !== undefined) {
          const err = new Error('Runtime does not support userQuestions') as Error & {
            option?: string;
          };
          err.name = 'RuntimeUnsupportedOptionError';
          err.option = 'userQuestions';
          throw err;
        }
        return base.openSession(options);
      }
    };
    const workspace = createAgentWorkspace({ dataDir, runtime, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    const result = await session.send('hello');
    expect(result.assistantText).toBe('hi');
    expect(openAttempts).toBe(2);
    const opened = base.getLastOpenedSession('claude')!;
    expect(opened.options.userQuestions).toBeUndefined();

    // Once learned unsupported for this runtime, rebind skips userQuestions without another failed attempt.
    await session.updateSettings({ model: 'm2' });
    const secondResult = await session.send('hello');
    expect(secondResult.assistantText).toBe('hi again');
    expect(openAttempts).toBe(3);
    expect(base.getLastOpenedSession('claude')!.options.userQuestions).toBeUndefined();
    await session.dispose();
    await workspace.dispose();
  });

  it('preserves concurrent updateMetadata writes made while turn finalization emits ledger events', async () => {
    const dataDir = makeTempDir('sdr-l2-cr03-');
    const cwd = makeTempDir('sdr-l2-cr03-cwd-');
    const fake = createFakeRuntime({
      turns: [{ matchText: 'hello', replyText: 'hi' }]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    let updatePromise: Promise<unknown> | null = null;
    session.events((event) => {
      if (event.kind === 'ledger_appended' && updatePromise === null) {
        updatePromise = session.updateMetadata({ title: 'Auto Title' });
      }
    });
    const result = await session.send('hello');
    expect(result.assistantText).toBe('hi');
    expect(updatePromise).not.toBeNull();
    await updatePromise;
    expect(session.state.title).toBe('Auto Title');
    expect(session.state.turnCount).toBe(1);

    await session.dispose();
    await workspace.dispose();
  });

  it('forwards providerId on mount and rebinds when only providerId changes, stripping the old provider prefix', async () => {
    const dataDir = makeTempDir('sdr-l2-a07-');
    const cwd = makeTempDir('sdr-l2-a07-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'hello', replyText: 'one' },
        { matchText: 'hello', replyText: 'two' }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake, handoff: false });
    const session = await workspace.openSession({
      cwd,
      runtimeId: 'claude',
      providerId: 'provider-old',
      model: 'provider-old/m1'
    });
    await session.send('hello');
    expect(fake.getLastOpenedSession('claude')!.options).toMatchObject({
      providerId: 'provider-old',
      model: 'provider-old/m1'
    });

    const updatedSettings = await session.updateSettings({ providerId: 'provider-new' });
    expect(updatedSettings.providerId).toBe('provider-new');
    expect(updatedSettings.model).toBe('provider-new/m1');
    expect(updatedSettings.model).not.toContain('provider-old/');
    expect(fake.getActiveSessionCount()).toBe(0);

    await session.send('hello');
    const opened = fake.getOpenedSessions();
    expect(opened).toHaveLength(2);
    expect(opened[1]!.options).toMatchObject({
      providerId: 'provider-new',
      model: 'provider-new/m1'
    });

    const clearedProvider = await session.updateSettings({ providerId: null });
    expect(clearedProvider.providerId).toBeNull();
    expect(clearedProvider.model).toBe('m1');

    await session.dispose();
    await workspace.dispose();
  });

  it('clears pending MCP questions when ask-user times out', async () => {
    const dataDir = makeTempDir('sdr-l2-cr02-');
    const cwd = makeTempDir('sdr-l2-cr02-cwd-');
    const fake = createFakeRuntime({
      turns: [{ matchText: 'mount', replyText: 'mounted' }]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fake,
      handoff: false,
      plugins: [createAskUserPlugin({ timeoutMs: 40 })]
    });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('mount');
    const claudeOpen = fake.getLastOpenedSession('claude')!;
    const askConfig = claudeOpen.options.mcp?.servers.find(
      (server) => server.name === 'sidera_ask_user'
    );
    const server = parseHttpServerConfig(askConfig!);

    const callPromise = mcpCall(server.url, server.token, 'ask_user', {
      questions: [{ id: 'q1', question: 'Will time out?', options: ['A', 'B'] }]
    }).catch(() => null);
    await waitFor(() => session.listPendingQuestions().length === 1);
    await waitFor(() => session.listPendingQuestions().length === 0, 2000);
    await callPromise;
    expect(session.listPendingQuestions()).toEqual([]);

    await session.dispose();
    await workspace.dispose();
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentValidationError,
  createAgentWorkspace,
  createFakeRuntime,
  createFsSessionStore,
  type AgentPlugin,
  type SessionStorePort
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createSlowSaveStore(dataDir: string, delayMs: number): SessionStorePort {
  const base = createFsSessionStore(dataDir);
  return {
    saveSessionState: async (sessionId, state) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      await base.saveSessionState(sessionId, state);
    },
    loadSessionState: (sessionId) => base.loadSessionState(sessionId),
    listSessions: () => base.listSessions(),
    deleteSession: (sessionId) => base.deleteSession(sessionId),
    appendLedgerEntry: (sessionId, entry) => base.appendLedgerEntry(sessionId, entry),
    readLedgerEntries: (sessionId, filter) => base.readLedgerEntries(sessionId, filter),
    searchLedger: (sessionId, query) => base.searchLedger(sessionId, query),
    writeBlob: (sessionId, blobId, content) => base.writeBlob(sessionId, blobId, content),
    readBlob: (sessionId, blobId) => base.readBlob(sessionId, blobId)
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('step1b L2 BeforeMountPluginContext env seam', () => {
  it('forwards ctx.setEnv values into RuntimePort.openSession options.env', async () => {
    const dataDir = makeTempDir('sdr-step1b-l2-env-');
    const cwd = makeTempDir('sdr-step1b-l2-env-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'ping env', replyText: 'pong env' }]
    });
    const plugin: AgentPlugin = {
      id: 'env-injector',
      onBeforeMount(ctx) {
        ctx.setEnv('SIDERA_CHAT_ID', ctx.sessionId);
        ctx.setEnv('NULL_VAR', null);
        ctx.setEnv('  TRIMMED_KEY  ', 'trimmed-value');
      }
    };
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fakeRuntime,
      plugins: [plugin],
      handoff: false
    });
    try {
      const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
      const result = await session.send('ping env');
      expect(result.assistantText).toBe('pong env');
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(1);
      expect(fakeRuntime.getOpenedSessions()[0]?.options.env).toEqual({
        SIDERA_CHAT_ID: session.id,
        NULL_VAR: null,
        TRIMMED_KEY: 'trimmed-value'
      });
    } finally {
      await workspace.dispose();
    }
  });

  it.each([
    ['empty key', ''],
    ['whitespace key', '   '],
    ['key containing equals', 'BAD=KEY'],
    ['key containing NUL', 'BAD\0KEY']
  ])('rejects %s with AgentValidationError without leaking plugin state', async (_label, invalidKey) => {
    const dataDir = makeTempDir('sdr-step1b-l2-env-invalid-');
    const cwd = makeTempDir('sdr-step1b-l2-env-invalid-cwd-');
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'never runs', replyText: 'never' }]
    });
    const plugin: AgentPlugin = {
      id: 'bad-env-plugin',
      onBeforeMount(ctx) {
        ctx.setEnv('VALID_BEFORE_INVALID', 'must-not-leak');
        ctx.setEnv(invalidKey, 'value');
      }
    };
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fakeRuntime,
      plugins: [plugin],
      handoff: false
    });
    try {
      const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
      let caught: unknown;
      try {
        await session.send('never runs');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AgentValidationError);
      expect((caught as Error).message).toMatch(/Invalid environment variable key/);
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(0);
      expect(fakeRuntime.getActiveSessionCount()).toBe(0);
      expect(session.state.turnCount).toBe(0);
    } finally {
      await workspace.dispose();
    }
  });

  it('rejects NUL bytes in env values with AgentValidationError', async () => {
    const dataDir = makeTempDir('sdr-step1b-l2-env-value-');
    const cwd = makeTempDir('sdr-step1b-l2-env-value-cwd-');
    const fakeRuntime = createFakeRuntime();
    const plugin: AgentPlugin = {
      id: 'bad-env-value-plugin',
      onBeforeMount(ctx) {
        ctx.setEnv('BAD_VALUE', 'has\0nul');
      }
    };
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fakeRuntime,
      plugins: [plugin],
      handoff: false
    });
    try {
      const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
      let caught: unknown;
      try {
        await session.send('anything');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AgentValidationError);
      expect((caught as Error).message).toMatch(/Invalid environment variable value/);
      expect(fakeRuntime.getOpenedSessions()).toHaveLength(0);
    } finally {
      await workspace.dispose();
    }
  });

  it('exposes workspace.hasPlugin with id matching and exact instance reference equality', async () => {
    const dataDir = makeTempDir('sdr-step1b-has-plugin-');
    const firstPlugin: AgentPlugin = { id: 'same-id-plugin', onBeforeMount() {} };
    const secondPlugin: AgentPlugin = { id: 'same-id-plugin', onBeforeMount() {} };
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: createFakeRuntime(),
      plugins: [firstPlugin],
      handoff: false
    });
    try {
      expect(workspace.hasPlugin(firstPlugin)).toBe(true);
      expect(workspace.hasPlugin(secondPlugin)).toBe(false);
      expect(workspace.hasPlugin('same-id-plugin')).toBe(true);
      expect(workspace.hasPlugin('missing-plugin')).toBe(false);
      expect(workspace.hasPlugin('sidera-handoff')).toBe(false);
    } finally {
      await workspace.dispose();
    }

    const handoffWorkspace = createAgentWorkspace({
      dataDir: makeTempDir('sdr-step1b-has-plugin-handoff-'),
      runtime: createFakeRuntime(),
      handoff: true
    });
    try {
      expect(handoffWorkspace.hasPlugin('sidera-handoff')).toBe(true);
    } finally {
      await handoffWorkspace.dispose();
    }
  });

  it('drains queued input enqueued during a setCwd busy window after setCwd finishes', async () => {
    const dataDir = makeTempDir('sdr-step1b-drain-cwd-');
    const cwdA = makeTempDir('sdr-step1b-drain-cwd-a-');
    const cwdB = makeTempDir('sdr-step1b-drain-cwd-b-');
    const store = createSlowSaveStore(dataDir, 80);
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'queued during set cwd', replyText: 'queued setcwd reply' }]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fakeRuntime,
      sessionStore: store,
      handoff: false
    });
    try {
      const session = await workspace.openSession({ cwd: cwdA, runtimeId: 'claude' });
      const setCwdPromise = session.setCwd(cwdB);
      await waitFor(() => session.isBusy);
      const queued = await session.enqueue('queued during set cwd');
      expect(queued.text).toBe('queued during set cwd');
      await setCwdPromise;
      await waitFor(() => session.state.turnCount === 1);
      expect(session.state.cwd).toBe(path.resolve(cwdB));
      expect(session.state.queuedInputs).toHaveLength(0);
      expect(session.state.turnCount).toBe(1);
      expect(fakeRuntime.getPrompts()).toEqual(['queued during set cwd']);
      expect(fakeRuntime.getLastOpenedSession('claude')?.options.cwd).toBe(path.resolve(cwdB));
    } finally {
      await workspace.dispose();
    }
  });

  it('drains queued input enqueued during an updateSettings busy window after updateSettings finishes', async () => {
    const dataDir = makeTempDir('sdr-step1b-drain-settings-');
    const cwd = makeTempDir('sdr-step1b-drain-settings-cwd-');
    const store = createSlowSaveStore(dataDir, 80);
    const fakeRuntime = createFakeRuntime({
      turns: [{ matchText: 'queued during update settings', replyText: 'queued settings reply' }]
    });
    const workspace = createAgentWorkspace({
      dataDir,
      runtime: fakeRuntime,
      sessionStore: store,
      handoff: false
    });
    try {
      const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
      const updatePromise = session.updateSettings({ effort: 'high' });
      await waitFor(() => session.isBusy);
      const queued = await session.enqueue('queued during update settings');
      expect(queued.text).toBe('queued during update settings');
      await updatePromise;
      await waitFor(() => session.state.turnCount === 1);
      expect(session.state.effort).toBe('high');
      expect(session.state.queuedInputs).toHaveLength(0);
      expect(session.state.turnCount).toBe(1);
      expect(fakeRuntime.getPrompts()).toEqual(['queued during update settings']);
      expect(fakeRuntime.getLastOpenedSession('claude')?.options.effort).toBe('high');
    } finally {
      await workspace.dispose();
    }
  });
});

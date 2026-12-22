import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AgentValidationError,
  createAgentWorkspace,
  createFakeRuntime,
  type AgentPlugin
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
});

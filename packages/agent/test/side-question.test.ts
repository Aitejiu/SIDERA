import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createAgentWorkspace,
  createFakeRuntime,
  createSideraRuntimeAdapter,
  type RuntimePort
} from '../src/index.js';

type TestRuntimeEngine = NonNullable<Parameters<typeof createSideraRuntimeAdapter>[0]>;
type TestL1Session = Awaited<ReturnType<TestRuntimeEngine['openSession']>>;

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

describe('L2-OAR-0155 universal zero-pollution session.askSideQuestion', () => {
  it('uses the native fork path when the live runtime session exposes askSideQuestion and leaves ledger/turnCount untouched', async () => {
    const dataDir = makeTempDir('sdr-l2-side-native-');
    const cwd = makeTempDir('sdr-l2-side-native-cwd-');
    const base = createFakeRuntime({
      turns: [{ matchText: 'main turn', replyText: 'main answer' }]
    });
    const nativeCalls: Array<Record<string, unknown>> = [];
    const runtime: RuntimePort = {
      ...base,
      async openSession(options) {
        const session = await base.openSession(options);
        return {
          ...session,
          async askSideQuestion(input) {
            nativeCalls.push({ ...input });
            return {
              ok: true,
              answer: 'native fork side answer',
              usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 },
              mechanism: 'native_fork' as const
            };
          }
        };
      }
    };
    const workspace = createAgentWorkspace({ dataDir, runtime });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('main turn');

    const ledgerBefore = await session.readLedger();
    const stateBefore = session.state;
    expect(stateBefore.turnCount).toBe(1);
    expect(ledgerBefore).toHaveLength(1);

    const result = await session.askSideQuestion('What changed?', {
      model: 'claude-side',
      timeoutMs: 1200
    });
    expect(result).toMatchObject({
      ok: true,
      question: 'What changed?',
      answer: 'native fork side answer',
      usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 },
      mechanism: 'native_fork',
      runtimeId: 'claude'
    });
    expect(Date.parse(result.answeredAt)).not.toBeNaN();
    expect(nativeCalls).toHaveLength(1);
    expect(nativeCalls[0]).toMatchObject({
      question: 'What changed?',
      model: 'claude-side',
      timeoutMs: 1200
    });

    expect((await session.readLedger()).length).toBe(ledgerBefore.length);
    expect(session.state.turnCount).toBe(stateBefore.turnCount);
    expect(session.state.nativeCursors).toEqual(stateBefore.nativeCursors);
    // The native path must not open an ephemeral read-only side session.
    expect(base.getOpenedSessions().some((entry) => entry.options.ephemeral === true)).toBe(false);

    await session.dispose();
    await workspace.dispose();
  });

  it('falls back to a one-shot ephemeral read-only session, trusts no main state, and removes the temp profile root', async () => {
    const dataDir = makeTempDir('sdr-l2-side-ephemeral-');
    const cwd = makeTempDir('sdr-l2-side-ephemeral-cwd-');
    const fake = createFakeRuntime({
      turns: [
        { matchText: 'main turn', replyText: 'main answer' },
        {
          matchText: 'What is the status?',
          replyText: 'ephemeral side answer',
          usage: { inputTokens: 11, outputTokens: 4 }
        }
      ]
    });
    const workspace = createAgentWorkspace({ dataDir, runtime: fake });
    const session = await workspace.openSession({ cwd, runtimeId: 'claude' });
    await session.send('main turn');
    const mainNativeId = fake.getLastOpenedSession('claude')!.sessionId;

    const ledgerBefore = await session.readLedger();
    const stateBefore = session.state;
    expect(stateBefore.turnCount).toBe(1);
    expect(ledgerBefore).toHaveLength(1);
    expect(stateBefore.nativeCursors.claude?.syncedThroughTurn).toBe(1);

    const result = await session.askSideQuestion('What is the status?', {
      model: 'fake-side-model'
    });
    expect(result).toMatchObject({
      ok: true,
      question: 'What is the status?',
      answer: 'ephemeral side answer',
      usage: { inputTokens: 11, outputTokens: 4 },
      mechanism: 'ephemeral_readonly',
      runtimeId: 'claude'
    });
    expect(Date.parse(result.answeredAt)).not.toBeNaN();

    // Main ledger, turnCount, native cursor and native main-session prompt history are untouched.
    expect(await session.readLedger()).toHaveLength(ledgerBefore.length);
    expect(session.state.turnCount).toBe(stateBefore.turnCount);
    expect(session.state.nativeCursors).toEqual(stateBefore.nativeCursors);
    const mainPrompts = fake.getPrompts(mainNativeId);
    expect(mainPrompts).toEqual([expect.stringContaining('main turn')]);
    expect(mainPrompts.some((prompt) => prompt.includes('What is the status?'))).toBe(false);

    const ephemeralOpened = fake
      .getOpenedSessions()
      .find((entry) => entry.options.ephemeral === true);
    expect(ephemeralOpened).toBeDefined();
    expect(ephemeralOpened!.options).toMatchObject({
      runtimeId: 'claude',
      cwd: path.resolve(cwd),
      ephemeral: true,
      permissions: { mode: 'read-only' },
      model: 'fake-side-model'
    });
    expect(path.resolve(ephemeralOpened!.options.profileRoot).startsWith(path.resolve(dataDir))).toBe(
      true
    );
    expect(fs.existsSync(ephemeralOpened!.options.profileRoot)).toBe(false);
    expect(fake.getActiveSessionCount()).toBe(1);

    const ephemeralPrompt = fake.getPrompts(ephemeralOpened!.sessionId)[0] ?? '';
    expect(ephemeralPrompt).toContain('main answer');
    expect(ephemeralPrompt).toContain('What is the status?');
    expect(ephemeralPrompt.toLowerCase()).toContain('read-only');

    await session.dispose();
    await workspace.dispose();
  });

  it('cleans up the temporary side-question profile root even when ephemeral session open fails', async () => {
    const dataDir = makeTempDir('sdr-l2-side-failure-');
    const cwd = makeTempDir('sdr-l2-side-failure-cwd-');
    const base = createFakeRuntime();
    const runtime: RuntimePort = {
      ...base,
      async openSession(options) {
        if (options.ephemeral === true) {
          throw new Error('ephemeral open exploded');
        }
        return base.openSession(options);
      }
    };
    const workspace = createAgentWorkspace({ dataDir, runtime });
    const session = await workspace.openSession({ cwd, runtimeId: 'codex' });

    const result = await session.askSideQuestion('Will cleanup happen?');
    expect(result).toMatchObject({
      ok: false,
      question: 'Will cleanup happen?',
      answer: null,
      errorMessage: 'ephemeral open exploded',
      mechanism: 'ephemeral_readonly',
      runtimeId: 'codex'
    });
    const leftovers = fs
      .readdirSync(dataDir)
      .filter((entry) => entry.startsWith('side-question-'));
    expect(leftovers).toEqual([]);
    expect((await session.readLedger()).length).toBe(0);
    expect(session.state.turnCount).toBe(0);

    await session.dispose();
    await workspace.dispose();
  });

  it('passes through L1-OAR-0155 runtime contract metadata and adapter methods', async () => {
    const fake = createFakeRuntime({
      authStatuses: { claude: { trainingOptIn: true } },
      models: {
        claude: [
          {
            id: 'sonnet',
            label: 'Sonnet',
            effortLevels: ['low', 'high'],
            effortDetails: [
              { id: 'low', displayName: 'Low', description: 'faster' },
              { id: 'high' }
            ],
            serviceTiers: ['fast'],
            serviceTierDetails: [{ id: 'fast', displayName: 'Fast' }],
            defaultServiceTier: 'fast'
          }
        ]
      },
      updates: {
        claude: {
          runtimeId: 'claude',
          currentVersion: '1.0.0',
          latestVersion: '1.2.0',
          updateAvailable: true,
          managedExternally: true,
          unavailableReason: 'package_manager',
          channel: 'stable',
          source: 'homebrew'
        }
      },
      upgrades: {
        claude: {
          runtimeId: 'claude',
          kind: 'upgraded',
          previousVersion: '1.0.0',
          installedVersion: '1.2.0',
          output: 'done'
        }
      },
      capabilities: {
        claude: {
          steer: true,
          images: true,
          manualCompaction: true,
          stopTask: false,
          fileChanges: true,
          nativeSessionFile: true,
          sideQuestion: false,
          ephemeral: true,
          upgrade: true,
          historyInjection: false,
          mcpTransports: ['stdio', 'http'],
          supportsMcpCredentials: true,
          supportsSystemPromptReplace: true,
          supportsAppendSystemPrompt: true,
          supportsNativeReadOnly: true,
          supportsSandboxReadOnlyFallback: true
        }
      }
    });
    expect((await fake.authStatus('claude')).trainingOptIn).toBe(true);
    expect((await fake.listModels('claude'))[0]).toMatchObject({
      effortDetails: expect.any(Array),
      serviceTierDetails: expect.any(Array),
      defaultServiceTier: 'fast'
    });
    expect((await fake.checkUpdate('claude'))?.managedExternally).toBe(true);
    expect((await fake.probe('claude')).capabilities).toMatchObject({
      ephemeral: true,
      upgrade: true
    });
    expect(await fake.upgrade?.('claude')).toMatchObject({ kind: 'upgraded' });

    const l1Calls: Array<Record<string, unknown>> = [];
    const adapter = createSideraRuntimeAdapter({
      async upgrade(runtimeId, options) {
        l1Calls.push({ type: 'upgrade', runtimeId, options });
        return {
          runtimeId,
          kind: 'unsupported',
          reason: 'upgrade_not_supported'
        };
      },
      async openSession(options) {
        l1Calls.push({ type: 'open', options });
        return {
          id: 'l1-side-session',
          runtimeId: 'claude',
          profileDir: '/tmp/profile',
          effectivePermissions: { requestedMode: 'full-access', mechanism: 'bypass' },
          capabilities: { durableQueue: true, attribution: 'attributed', images: true },
          prompt: async () => ({ accepted: true }),
          queue: async () => ({ accepted: true }),
          abort: async () => ({ accepted: true }),
          async dispose() {},
          events: () => () => {},
          usage: () => ({ value: { total: null }, seq: 0 }),
          contextUsage: () => ({ value: null, seq: 0 }),
          model: () => ({ value: null, seq: 0 }),
          async askSideQuestion(input: { readonly question: string }) {
            l1Calls.push({ type: 'askSideQuestion', input });
            return {
              ok: true,
              answer: 'adapter side answer',
              usage: { inputTokens: 2, outputTokens: 1 },
              mechanism: 'native_fork' as const
            };
          }
        } as unknown as TestL1Session;
      }
    } as unknown as TestRuntimeEngine);

    expect(await adapter.upgrade?.('claude', { timeoutMs: 99 })).toEqual({
      runtimeId: 'claude',
      kind: 'unsupported',
      reason: 'upgrade_not_supported'
    });
    const wrapped = await adapter.openSession({
      runtimeId: 'claude',
      cwd: '/tmp',
      profileRoot: '/tmp/profile',
      ephemeral: true,
      maxTokens: 256,
      effortFallback: 'any'
    });
    expect(l1Calls.find((entry) => entry.type === 'open')?.options).toMatchObject({
      ephemeral: true,
      maxTokens: 256,
      effortFallback: 'any'
    });
    const side = await wrapped.askSideQuestion?.({ question: 'adapter question?' });
    expect(side).toEqual({
      ok: true,
      answer: 'adapter side answer',
      usage: { inputTokens: 2, outputTokens: 1 },
      mechanism: 'native_fork'
    });
    await wrapped.dispose();
  });
});

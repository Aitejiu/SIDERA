import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RuntimeNotFoundError,
  RuntimeSessionDisposedError,
  RuntimeUnsupportedOptionError,
  type RuntimeSessionEvent
} from '../src/contracts/index.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';
import { createRuntime } from '../src/index.js';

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

describe('engine + session-handle (scripted driver)', () => {
  it('registers all 15 built-in CLI descriptors and supports open harness/module registration', () => {
    const runtime = createRuntime({ driver: createScriptedDriver() });
    const ids = runtime.listDescriptors().map((d) => d.id);
    expect(ids).toEqual([
      'claude',
      'codex',
      'antigravity',
      'opencode',
      'pi',
      'dsh',
      'kimi',
      'grok',
      'qwen',
      'factory',
      'qoder',
      'codebuddy',
      'devin',
      'bottega',
      'muse'
    ]);

    runtime.registerHarness({
      id: 'meta',
      binaryNames: ['meta'],
      supportsCrossCwdResume: false,
      supportsHistoryInjection: false,
      profileEnv: { META_HOME: '.' }
    });
    expect(runtime.getDescriptor('meta')?.id).toBe('meta');
  });

  it('throws clear errors for unknown runtime and unsupported systemPrompt replacement on antigravity', async () => {
    const profileRoot = makeTempDir('sdr-err-prof-');
    const runtime = createRuntime({
      driver: createScriptedDriver(),
      hostHome: makeTempDir('sdr-err-home-')
    });

    await expect(
      runtime.openSession({ runtimeId: 'nonexistent', cwd: profileRoot, profileRoot })
    ).rejects.toThrow(RuntimeNotFoundError);

    await expect(
      runtime.openSession({
        runtimeId: 'antigravity',
        cwd: profileRoot,
        profileRoot,
        instructions: { systemPrompt: 'replace me' }
      })
    ).rejects.toThrow(RuntimeUnsupportedOptionError);
  });

  it('supports multi-turn scripted sessions, afterSeq replay, coalesceText, folds, and Presence-as-Capability', async () => {
    const profileRoot = makeTempDir('sdr-sess-prof-');
    const hostHome = makeTempDir('sdr-sess-home-');
    const driver = createScriptedDriver({
      scripts: {
        claude: [
          {
            sessionId: 's-minimal',
            model: 'sonnet-4',
            effort: 'high',
            capabilities: { steer: false, compact: false, injectHistory: false },
            turns: [
              {
                matchText: 'turn one',
                deltas: ['Hel', 'lo ', 'world'],
                messageId: 'm1',
                usage: { inputTokens: 10, outputTokens: 5 },
                contextUsage: { tokens: 15, contextWindow: 1000 }
              },
              {
                matchText: 'turn two',
                deltas: ['Part A', ' + B'],
                messageId: 'm2',
                toolCalls: [
                  {
                    callId: 't1',
                    toolName: 'read_file',
                    input: { path: 'a.txt' },
                    outputText: 'x'.repeat(200)
                  }
                ],
                usage: { inputTokens: 20, outputTokens: 8 },
                contextUsage: { tokens: 43, contextWindow: 1000 }
              }
            ]
          },
          {
            sessionId: 's-full',
            capabilities: {
              steer: true,
              withdraw: true,
              stopTask: true,
              compact: true,
              injectHistory: true,
              answerQuestion: true,
              nativeSessionFile: '/tmp/fake.jsonl',
              resources: { rss: 1024, processes: 1 }
            }
          }
        ]
      }
    });

    const runtime = createRuntime({ driver, hostHome, hostEnv: {} });
    const minimal = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      retainedBytes: 250
    });

    // Presence-as-Capability: absent methods are truly omitted from object
    expect('steer' in minimal).toBe(false);
    expect('withdraw' in minimal).toBe(false);
    expect('stopTask' in minimal).toBe(false);
    expect('compact' in minimal).toBe(false);
    expect('injectHistory' in minimal).toBe(false);
    expect('answerQuestion' in minimal).toBe(false);
    expect('nativeSessionFile' in minimal).toBe(false);
    expect('resources' in minimal).toBe(false);

    const live: RuntimeSessionEvent[] = [];
    const unsub = minimal.events((ev) => live.push(ev));

    expect(minimal.status()).toEqual({ value: 'idle', seq: -1 });
    expect(minimal.model().value).toBe('sonnet-4');
    expect(minimal.effort().value).toBe('high');

    await minimal.prompt('turn one');
    const afterFirstSeq = live[live.length - 1]!.seq;
    await minimal.prompt('turn two');
    unsub();

    expect(minimal.status().value).toBe('idle');
    expect(minimal.usage().value.total).toEqual({ inputTokens: 30, outputTokens: 13 });
    expect(minimal.contextUsage().value).toEqual({ tokens: 43, contextWindow: 1000 });

    // afterSeq replay yields only turn two events
    const replayed: RuntimeSessionEvent[] = [];
    minimal.events((ev) => replayed.push(ev), { afterSeq: afterFirstSeq })();
    expect(replayed.every((ev) => ev.seq > afterFirstSeq)).toBe(true);
    expect(replayed.some((ev) => ev.kind === 'turn_started')).toBe(true);

    // coalesceText merges consecutive text_delta sharing messageId
    const coalesced: RuntimeSessionEvent[] = [];
    minimal.events((ev) => coalesced.push(ev), { afterSeq: -1, coalesceText: true })();
    const textDeltas = coalesced.filter((ev) => ev.kind === 'text_delta');
    expect(textDeltas).toHaveLength(2);
    expect(textDeltas[0]?.text).toBe('Hello world');
    expect(textDeltas[1]?.text).toBe('Part A + B');

    // retainedBytes elided oversized tool_call payload while preserving seq/kind
    const elidedCalls = replayed.filter((ev) => ev.kind === 'tool_call' && ev.status === 'completed');
    expect(elidedCalls[0]?.outputText).toBeUndefined();

    // Idempotent dispose + subsequent calls throw RuntimeSessionDisposedError
    await minimal.dispose();
    await minimal.dispose();
    await expect(minimal.prompt('after dispose')).rejects.toThrow(RuntimeSessionDisposedError);

    // Full capability session exposes optional methods
    const full = await runtime.openSession({ runtimeId: 'claude', cwd: profileRoot, profileRoot });
    expect(typeof full.steer).toBe('function');
    expect(typeof full.withdraw).toBe('function');
    expect(typeof full.stopTask).toBe('function');
    expect(typeof full.compact).toBe('function');
    expect(typeof full.injectHistory).toBe('function');
    expect(typeof full.answerQuestion).toBe('function');
    expect(await full.nativeSessionFile?.()).toBe('/tmp/fake.jsonl');
    expect(await full.resources?.()).toEqual({ rss: 1024, processes: 1 });

    const injectRes = await full.injectHistory?.([
      { role: 'user', text: 'earlier q' },
      { role: 'assistant', text: 'earlier a' }
    ]);
    expect(injectRes).toEqual({
      supported: true,
      injectedCount: 2,
      threadId: 's-full',
      nativeSessionFile: '/tmp/fake.jsonl'
    });
    expect(driver.getInjectedHistory('s-full')).toHaveLength(2);

    const compactRes = await full.compact?.({ timeoutMs: 5_000 });
    expect(compactRes?.accepted).toBe(true);
    expect(compactRes?.checkpoint?.summaryText).toContain('scripted compaction checkpoint');

    const abortController = new AbortController();
    abortController.abort();
    const abortedCompact = await full.compact?.({ signal: abortController.signal });
    expect(abortedCompact?.accepted).toBe(false);

    // coalesceText with maxHoldMs flushes held text_delta after quiet window
    const timed: RuntimeSessionEvent[] = [];
    const unsubTimed = full.events((ev) => timed.push(ev), { coalesceText: { maxHoldMs: 25 } });
    await full.steer?.('hello');
    expect(timed).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(timed).toHaveLength(1);
    expect(timed[0]).toMatchObject({ kind: 'text_delta', text: '[steered] hello' });
    unsubTimed();

    await full.dispose();
  });

  it('rolls back registered module disposers if driver.openSession fails', async () => {
    const profileRoot = makeTempDir('sdr-rb-prof-');
    const hostHome = makeTempDir('sdr-rb-home-');
    const disposedOrder: string[] = [];

    const failingDriver = createScriptedDriver();
    const baseOpen = failingDriver.openSession.bind(failingDriver);
    failingDriver.openSession = async (input) => {
      if (input.options.model === 'boom') {
        throw new Error('open failed with sk-1234567890abcdef123456');
      }
      return baseOpen(input);
    };

    const runtime = createRuntime({ driver: failingDriver, hostHome, hostEnv: {} });
    runtime.registerModule({
      name: 'test-rollback',
      order: 50,
      apply(_ctx, builder) {
        builder.addDisposer(() => {
          disposedOrder.push('a');
        });
        builder.addDisposer(() => {
          disposedOrder.push('b');
        });
      }
    });

    await expect(
      runtime.openSession({ runtimeId: 'claude', cwd: profileRoot, profileRoot, model: 'boom' })
    ).rejects.toThrow('[REDACTED]');
    expect(disposedOrder).toEqual(['b', 'a']);
  });

  it('assigns strictly monotonic unique seq per event and keeps id getter dynamic across driver rebinds', async () => {
    const profileRoot = makeTempDir('sdr-seq-prof-');
    const hostHome = makeTempDir('sdr-seq-home-');
    let currentId = 'initial-id';
    let emitToHandle: ((ev: RuntimeSessionEvent) => void) | null = null;
    let probeEnvSeen: Readonly<Record<string, string | null>> | undefined;

    const baseDriver = createScriptedDriver();
    const driver = {
      ...baseDriver,
      async probe(id: string, opts?: { readonly env?: Readonly<Record<string, string | null>> }) {
        probeEnvSeen = opts?.env;
        return baseDriver.probe(id, opts);
      },
      async openSession() {
        return {
          get id() {
            return currentId;
          },
          runtimeId: 'codex',
          capabilities: { durableQueue: false, attribution: 'attributed' as const, images: false },
          prompt: async () => ({ accepted: true }),
          queue: async () => ({ accepted: true }),
          deliver: async () => ({ accepted: true, landed: 'prompted' as const }),
          abort: async () => ({ accepted: true }),
          dispose: async () => {},
          events(observer: (ev: RuntimeSessionEvent) => void) {
            emitToHandle = observer;
            return () => {
              emitToHandle = null;
            };
          },
          status: () => ({ value: 'idle' as const, seq: 999 }),
          model: () => ({ value: 'm1', seq: 999 }),
          effort: () => ({ value: null, seq: -1 }),
          usage: () => ({ value: { total: null }, seq: 999 }),
          contextUsage: () => ({ value: null, seq: 999 })
        };
      }
    };

    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { CUSTOM_PROBE_VAR: 'visible', CLAUDECODE: '1' }
    });
    await runtime.probe('codex');
    expect(probeEnvSeen?.CUSTOM_PROBE_VAR).toBe('visible');
    expect(probeEnvSeen?.HOME).toBe(hostHome);
    expect(probeEnvSeen?.CLAUDECODE).toBeNull();

    const session = await runtime.openSession({ runtimeId: 'codex', cwd: profileRoot, profileRoot });
    expect(session.id).toBe('initial-id');
    currentId = 'rebound-id';
    expect(session.id).toBe('rebound-id');

    // Simulate one raw driver frame emitting 3 events all sharing driver seq = 42
    emitToHandle?.({ seq: 42, kind: 'turn_started', turnId: 't1', agentPath: [] });
    emitToHandle?.({ seq: 42, kind: 'text_delta', text: 'first', agentPath: [] });
    emitToHandle?.({ seq: 42, kind: 'text_delta', text: 'second', agentPath: [] });
    emitToHandle?.({
      seq: 43,
      kind: 'usage',
      usage: { total: { inputTokens: 7, outputTokens: 3 } },
      contextUsage: { tokens: 10, contextWindow: 100 },
      agentPath: []
    });
    emitToHandle?.({ seq: 44, kind: 'turn_ended', outcome: 'completed', agentPath: [] });

    const all: RuntimeSessionEvent[] = [];
    session.events((ev) => all.push(ev), { afterSeq: -1 })();
    expect(all.map((ev) => ev.seq)).toEqual([0, 1, 2, 3, 4]);

    // Resuming strictly after seq 1 must NOT drop the sibling delta at seq 2
    const afterOne: RuntimeSessionEvent[] = [];
    session.events((ev) => afterOne.push(ev), { afterSeq: 1 })();
    expect(afterOne.map((ev) => ev.seq)).toEqual([2, 3, 4]);
    expect(afterOne[0]).toMatchObject({ kind: 'text_delta', text: 'second' });

    // Query folds must report unified monotonic seq (never OAR's raw 999)
    expect(session.status()).toEqual({ value: 'idle', seq: 4 });
    expect(session.usage()).toEqual({
      value: { total: { inputTokens: 7, outputTokens: 3 } },
      seq: 3
    });
    expect(session.contextUsage()).toEqual({
      value: { tokens: 10, contextWindow: 100 },
      seq: 3
    });
    expect(session.model().seq).toBe(-1);

    await session.dispose();
  });
});

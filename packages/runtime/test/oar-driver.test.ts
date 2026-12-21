import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { injectCodexHistory } from '../src/drivers/oar/codex-inject-history.js';
import {
  createClaudeCompactionProjector,
  createOarDriver,
  extractClaudeCompactionCheckpoint,
  extractCompactBoundary
} from '../src/drivers/oar/index.js';
import { createRuntime } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeCodexBin(dir: string, mode: 'ok' | 'method_not_found' | 'server_error'): string {
  const scriptPath = path.join(dir, 'fake-codex.mjs');
  const logPath = path.join(dir, 'rpc-log.jsonl');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const mode = ${JSON.stringify(mode)};
const logPath = ${JSON.stringify(logPath)};

fs.appendFileSync(logPath, JSON.stringify({ envCodexHome: process.env.CODEX_HOME ?? null }) + '\\n');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify(msg) + '\\n');
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'fake-codex/0.166.0' } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/resume' || msg.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId ?? 'thr-new' } } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/inject_items') {
    if (mode === 'method_not_found') {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    } else if (mode === 'server_error') {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'boom secret-token-abcdef' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { injected: msg.params.items.length } }) + '\\n');
    }
    return;
  }
});
`;
  fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

function writeHighFidelityFakeCodexBin(dir: string): string {
  const scriptPath = path.join(dir, 'hifi-codex.mjs');
  const script = `#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.178.0');
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === '--help') {
  console.log('Usage: codex app-server [OPTIONS]');
  process.exit(0);
}

const codexHome = process.env.CODEX_HOME || process.cwd();
const sessionsDir = path.join(codexHome, 'sessions');
fs.mkdirSync(sessionsDir, { recursive: true });
const rolloutPath = (id) => path.join(sessionsDir, 'rollout-' + id + '.jsonl');

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;

  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli/0.178.0' } }) + '\\n');
    return;
  }
  if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/start') {
    // Like real codex-cli 0.178.0: thread exists ONLY in memory until first turn or inject_items!
    const id = 'thr-' + crypto.randomBytes(6).toString('hex');
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id } } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/resume') {
    const id = msg.params?.threadId;
    const file = rolloutPath(id);
    if (!id || !fs.existsSync(file)) {
      process.stdout.write(JSON.stringify({
        id: msg.id,
        error: { code: -32000, message: 'no rollout found for thread id ' + id }
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id, path: file } } }) + '\\n');
    return;
  }
  if (msg.method === 'thread/inject_items') {
    const id = msg.params?.threadId;
    const file = rolloutPath(id);
    const rows = (msg.params?.items ?? []).map((item) => JSON.stringify(item)).join('\\n') + '\\n';
    fs.appendFileSync(file, rows, 'utf8');
    process.stdout.write(JSON.stringify({ id: msg.id, result: { injected: msg.params?.items?.length ?? 0 } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
});
`;
  fs.writeFileSync(scriptPath, script, { encoding: 'utf8', mode: 0o755 });
  return scriptPath;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('OAR driver helpers', () => {
  it('extracts plaintext CompactionCheckpoint from Claude system/compact_boundary + synthetic Summary frame', () => {
    const boundary = extractCompactBoundary(
      'system/compact_boundary',
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'anchor-123',
        compact_metadata: { pre_tokens: 90000, post_tokens: 4500 }
      },
      []
    );
    expect(boundary).toEqual({
      preTokens: 90000,
      postTokens: 4500,
      nativeAnchor: 'anchor-123',
      agentPath: []
    });

    // Non-summary synthetic user message must be ignored
    expect(
      extractClaudeCompactionCheckpoint(boundary, {
        type: 'user',
        isSynthetic: true,
        message: { content: 'Tool reminder noise' }
      })
    ).toBeNull();

    // Plaintext Summary: frame produces CompactionCheckpoint
    const checkpoint = extractClaudeCompactionCheckpoint(boundary, {
      type: 'user',
      isSynthetic: true,
      message: {
        content: [{ type: 'text', text: 'Summary: Preserved decisions D1 and D2.' }]
      }
    });
    expect(checkpoint).toEqual({
      summaryText: 'Summary: Preserved decisions D1 and D2.',
      visibility: 'plaintext',
      preTokens: 90000,
      postTokens: 4500,
      nativeAnchor: 'anchor-123'
    });
  });

  it('emits strictly one compaction ended event across Claude two-frame sequence and flushes non-summary or EOF cleanly', () => {
    const projector = createClaudeCompactionProjector();

    // Frame N: system/compact_boundary suppresses opaque compaction_ended
    const frameN = projector.processFrame(
      'system/compact_boundary',
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b-1',
        compact_metadata: { pre_tokens: 12000, post_tokens: 2000 }
      },
      [],
      10
    );
    expect(frameN.suppressOpaqueCompactionEnded).toBe(true);
    expect(frameN.emit).toEqual([]);

    // Frame N+1: synthetic Summary emits plaintext checkpoint exactly once
    const frameN1 = projector.processFrame(
      'user',
      {
        type: 'user',
        isSynthetic: true,
        message: { content: 'Summary: kept architecture decision A1.' }
      },
      [],
      11
    );
    expect(frameN1.suppressOpaqueCompactionEnded).toBe(false);
    expect(frameN1.emit).toHaveLength(1);
    expect(frameN1.emit[0]).toMatchObject({
      kind: 'compaction',
      phase: 'ended',
      checkpoint: {
        visibility: 'plaintext',
        summaryText: 'Summary: kept architecture decision A1.',
        preTokens: 12000,
        postTokens: 2000,
        nativeAnchor: 'b-1'
      }
    });

    // Second boundary followed by non-summary frame flushes opaque checkpoint exactly once
    const b2 = projector.processFrame(
      'system/compact_boundary',
      { type: 'system', subtype: 'compact_boundary', uuid: 'b-2' },
      [],
      20
    );
    expect(b2.suppressOpaqueCompactionEnded).toBe(true);
    const nonSummary = projector.processFrame(
      'assistant',
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Continuing.' }] } },
      [],
      21
    );
    expect(nonSummary.emit).toHaveLength(1);
    expect(nonSummary.emit[0]).toMatchObject({
      kind: 'compaction',
      phase: 'ended',
      checkpoint: { visibility: 'encrypted_or_opaque', summaryText: null, nativeAnchor: 'b-2' }
    });
    expect(projector.flushPending(22)).toEqual([]);

    // Boundary flushed at EOF emits once
    projector.processFrame('system/compact_boundary', { type: 'system', subtype: 'compact_boundary' }, [], 30);
    expect(projector.flushPending(31)).toHaveLength(1);
    expect(projector.flushPending(32)).toEqual([]);
  });

  it('rebinds session via dispose -> thread/start + inject_items -> resume when initial rollout is unpersisted', async () => {
    const dir = makeTempDir('sdr-codex-hifi-');
    const profileRoot = makeTempDir('sdr-codex-hifi-prof-');
    const fakeHome = makeTempDir('sdr-codex-hifi-home-');
    const codexBin = writeHighFidelityFakeCodexBin(dir);

    const runtime = createRuntime({
      hostHome: fakeHome,
      hostEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        OAR_CODEX_BIN: codexBin
      }
    });

    const session = await runtime.openSession({
      runtimeId: 'codex',
      cwd: dir,
      profileRoot
    });
    const initialId = session.id;
    expect(await session.nativeSessionFile?.()).toBeNull();

    const injected = await session.injectHistory?.([
      { role: 'user', text: 'Canary-HiFi-Fake' },
      { role: 'assistant', text: 'Ack-HiFi-Fake' }
    ]);
    expect(injected?.supported).toBe(true);
    expect(injected?.injectedCount).toBe(2);
    expect(injected?.threadId).toBeTruthy();
    expect(injected?.threadId).not.toBe(initialId);
    expect(session.id).toBe(injected?.threadId);

    const rolloutFile = await session.nativeSessionFile?.();
    expect(rolloutFile).toBeTruthy();
    expect(fs.existsSync(rolloutFile!)).toBe(true);
    expect(fs.readFileSync(rolloutFile!, 'utf8')).toContain('Canary-HiFi-Fake');

    await session.dispose();
  }, 20_000);

  it('falls back to passive credential stores and secret env vars in authStatus without leaking values', async () => {
    const emptyHome = makeTempDir('sdr-auth-empty-');
    const ocConfigDir = path.join(emptyHome, '.config', 'opencode');
    fs.mkdirSync(ocConfigDir, { recursive: true });
    // Config-only opencode.json must NOT produce a false positive
    fs.writeFileSync(path.join(ocConfigDir, 'opencode.json'), JSON.stringify({ theme: 'dark' }), 'utf8');

    const emptyRt = createRuntime({
      hostHome: emptyHome,
      hostEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        XDG_DATA_HOME: path.join(emptyHome, '.local', 'share'),
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        DSH_HOME: path.join(emptyHome, '.dsh'),
        OPENAI_API_KEY: null as unknown as string,
        DEEPSEEK_API_KEY: null as unknown as string
      }
    });
    expect((await emptyRt.authStatus('opencode')).authenticated).toBe(false);
    expect((await emptyRt.authStatus('dsh')).authenticated).toBe(false);

    // Populate credential store files
    const ocAuthFile = path.join(emptyHome, '.local', 'share', 'opencode', 'auth.json');
    fs.mkdirSync(path.dirname(ocAuthFile), { recursive: true });
    fs.writeFileSync(ocAuthFile, JSON.stringify({ openai: { key: 'super-secret-oc-key' } }), 'utf8');

    const dshCredFile = path.join(emptyHome, '.dsh', '.credentials.yaml');
    fs.mkdirSync(path.dirname(dshCredFile), { recursive: true });
    fs.writeFileSync(dshCredFile, 'deepseek: super-secret-dsh-key\n', 'utf8');

    const storeOc = await emptyRt.authStatus('opencode');
    expect(storeOc.authenticated).toBe(true);
    expect(storeOc.method).toBe('store');
    expect(JSON.stringify(storeOc)).not.toContain('super-secret-oc-key');

    const storeDsh = await emptyRt.authStatus('dsh');
    expect(storeDsh.authenticated).toBe(true);
    expect(storeDsh.method).toBe('store');
    expect(JSON.stringify(storeDsh)).not.toContain('super-secret-dsh-key');

    // Secret env var detection without leaking the value
    const envOnlyHome = makeTempDir('sdr-auth-env-');
    const envRt = createRuntime({
      hostHome: envOnlyHome,
      hostEnv: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        XDG_DATA_HOME: path.join(envOnlyHome, '.local', 'share'),
        DSH_HOME: path.join(envOnlyHome, '.dsh'),
        OPENAI_API_KEY: 'sk-env-secret-value-1234567890'
      }
    });
    const envOc = await envRt.authStatus('opencode');
    expect(envOc.authenticated).toBe(true);
    expect(envOc.method).toBe('env');
    expect(JSON.stringify(envOc)).not.toContain('sk-env-secret-value-1234567890');
  });

  it('injects history via codex app-server JSON-RPC and propagates isolated CODEX_HOME', async () => {
    const dir = makeTempDir('sdr-codex-ok-');
    const codexBin = writeFakeCodexBin(dir, 'ok');
    const isolatedHome = path.join(dir, 'isolated-codex');
    fs.mkdirSync(isolatedHome, { recursive: true });

    const res = await injectCodexHistory({
      codexCommand: codexBin,
      cwd: dir,
      env: { CODEX_HOME: isolatedHome },
      threadId: 'thr-existing',
      nativeSessionFile: '/tmp/thr.jsonl',
      items: [
        { role: 'user', text: 'Remember token alpha' },
        { role: 'assistant', text: 'Noted token alpha' }
      ]
    });

    expect(res).toEqual({
      supported: true,
      injectedCount: 2,
      threadId: 'thr-existing',
      nativeSessionFile: '/tmp/thr.jsonl'
    });

    const lines = fs
      .readFileSync(path.join(dir, 'rpc-log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ envCodexHome: isolatedHome });
    expect(lines[1].method).toBe('initialize');
    expect(lines[2].method).toBe('initialized');
    expect(lines[3].method).toBe('thread/resume');
    expect(lines[4].method).toBe('thread/inject_items');
    expect(lines[4].params).toEqual({
      threadId: 'thr-existing',
      items: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Remember token alpha' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Noted token alpha' }] }
      ]
    });
  });

  it('degrades gracefully when codex app-server returns -32601 Method not found', async () => {
    const dir = makeTempDir('sdr-codex-old-');
    const codexBin = writeFakeCodexBin(dir, 'method_not_found');

    const res = await injectCodexHistory({
      codexCommand: codexBin,
      cwd: dir,
      env: {},
      items: [{ role: 'user', text: 'hello' }]
    });

    expect(res).toEqual({
      supported: false,
      injectedCount: 0,
      threadId: 'thr-new',
      nativeSessionFile: null,
      reason: 'method_not_found'
    });
  });

  it('redacts non-32601 RPC errors and short-circuits empty item lists', async () => {
    const dir = makeTempDir('sdr-codex-err-');
    const codexBin = writeFakeCodexBin(dir, 'server_error');

    expect(
      await injectCodexHistory({ codexCommand: '/does/not/exist', cwd: dir, env: {}, items: [] })
    ).toEqual({ supported: true, injectedCount: 0, nativeSessionFile: null });

    await expect(
      injectCodexHistory({
        codexCommand: codexBin,
        cwd: dir,
        env: {},
        items: [{ role: 'user', text: 'hello' }],
        redact: (text) => text.replace('secret-token-abcdef', '[REDACTED]')
      })
    ).rejects.toThrow('[REDACTED]');
  });

  it('routes pi through subprocess RPC honoring OAR_PI_BIN and isolated OAR_PI_AGENT_DIR', async () => {
    const dir = makeTempDir('sdr-pi-rpc-');
    const fakeHome = makeTempDir('sdr-pi-home-');
    const agentDir = path.join(dir, 'isolated-agent');
    const logPath = path.join(dir, 'pi-probe.log');
    const fakePi = path.join(dir, 'fake-pi.mjs');
    const script = `#!/usr/bin/env node
import fs from 'node:fs';
const logPath = ${JSON.stringify(logPath)};
fs.appendFileSync(
  logPath,
  JSON.stringify({
    args: process.argv.slice(2),
    oarPiAgentDir: process.env.OAR_PI_AGENT_DIR ?? null,
    piCodingAgentDir: process.env.PI_CODING_AGENT_DIR ?? null,
    home: process.env.HOME ?? null
  }) + '\\n',
  'utf8'
);
if (process.argv.includes('--version')) {
  process.stdout.write('1.4.0\\n');
  process.exit(0);
}
process.exit(0);
`;
    fs.writeFileSync(fakePi, script, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(fakePi, 0o755);

    const runtime = createRuntime({
      driver: createOarDriver(),
      hostHome: fakeHome,
      hostEnv: {
        PATH: process.env.PATH ?? '',
        OAR_PI_BIN: fakePi,
        OAR_PI_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir
      }
    });
    const probed = await runtime.probe('pi');
    expect(probed.installed).toBe(true);
    expect(fs.realpathSync(probed.binaryPath!)).toBe(fs.realpathSync(fakePi));
    expect(probed.version).toBe('1.4.0');
    expect(probed.meetsMinVersion).toBe(true);

    const logLines = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as {
        args: string[];
        oarPiAgentDir: string | null;
        piCodingAgentDir: string | null;
        home: string | null;
      });
    expect(logLines.length).toBeGreaterThan(0);
    expect(logLines.some((entry) => entry.args.includes('--version'))).toBe(true);
    expect(logLines[0]!.oarPiAgentDir).toBe(agentDir);
    expect(logLines[0]!.piCodingAgentDir).toBe(agentDir);

    const missingRuntime = createRuntime({
      driver: createOarDriver(),
      hostHome: fakeHome,
      hostEnv: {
        PATH: process.env.PATH ?? '',
        OAR_PI_BIN: path.join(dir, 'missing-pi')
      }
    });
    const missingProbe = await missingRuntime.probe('pi');
    expect(missingProbe.installed).toBe(false);
    await expect(
      missingRuntime.openSession({
        runtimeId: 'pi',
        cwd: dir,
        profileRoot: path.join(dir, 'missing-pi-profiles')
      })
    ).rejects.toThrow('not available');
  });

  it('authStatus(pi) falls back to isolated credential stores when subprocess providers refuse changed env', async () => {
    const dir = makeTempDir('sdr-pi-auth-');
    const fakeHome = makeTempDir('sdr-pi-auth-home-');
    const agentDir = path.join(fakeHome, '.pi', 'agent');
    const fakePi = path.join(dir, 'fake-pi.mjs');
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  process.stdout.write('1.4.0\\n');
  process.exit(0);
}
process.exit(0);
`,
      { encoding: 'utf8', mode: 0o755 }
    );
    fs.chmodSync(fakePi, 0o755);

    const runtime = createRuntime({
      driver: createOarDriver(),
      hostHome: fakeHome,
      hostEnv: {
        PATH: process.env.PATH ?? '',
        OAR_PI_BIN: fakePi,
        OAR_PI_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir,
        HC_TERMINAL_ID: 't1'
      }
    });

    const absent = await runtime.authStatus('pi');
    expect(absent).toMatchObject({ runtimeId: 'pi', authenticated: false });

    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, 'auth.json'),
      JSON.stringify({ 'opencode-go': { type: 'api_key', key: 'test' } }),
      'utf8'
    );

    const present = await runtime.authStatus('pi');
    expect(present).toMatchObject({ runtimeId: 'pi', authenticated: true, method: 'store' });
  });

  it('probes locally installed CLIs passively with zero model calls or tokens', async () => {
    const runtime = createRuntime();
    const results = await runtime.probeAll();

    expect(results).toHaveLength(15);
    const byId = new Map(results.map((r) => [r.runtimeId, r]));
    const installed = results.filter((r) => r.installed);
    expect(installed.length).toBeGreaterThan(0);

    for (const entry of installed) {
      expect(entry.capabilities).toBeDefined();
      // Executable installations carry binaryPath + version; bundled SDK runtimes (e.g. pi, bottega) are deliberately versionless.
      if (entry.binaryPath !== undefined && entry.meetsMinVersion) {
        expect(entry.version?.length ?? 0).toBeGreaterThan(0);
      }
    }

    const codex = byId.get('codex');
    if (codex?.installed) {
      expect(codex.capabilities?.historyInjection).toBe(true);
      expect(codex.capabilities?.supportsNativeReadOnly).toBe(true);
    }

    const agy = byId.get('antigravity');
    if (agy?.installed) {
      expect(agy.capabilities?.supportsSystemPromptReplace).toBe(false);
      expect(agy.capabilities?.supportsMcpCredentials).toBe(false);
      expect(agy.capabilities?.supportsSandboxReadOnlyFallback).toBe(true);
    }
  }, 30_000);

  it('runs zero-token live Codex injectHistory into isolated profile rollout JSONL when codex is installed', async () => {
    const runtime = createRuntime();
    const codexProbe = await runtime.probe('codex');
    if (!codexProbe.installed) {
      return;
    }

    const workDir = makeTempDir('sdr-live-codex-cwd-');
    const profileRoot = makeTempDir('sdr-live-codex-prof-');
    const session = await runtime.openSession({
      runtimeId: 'codex',
      cwd: workDir,
      profileRoot
    });

    try {
      const result = await session.injectHistory?.([
        { role: 'user', text: 'Canary-L1A' },
        { role: 'assistant', text: 'Ack-L1A' }
      ]);
      expect(result?.supported).toBe(true);
      expect(result?.injectedCount).toBe(2);
      expect(result?.threadId).toBe(session.id);

      const rolloutFile = await session.nativeSessionFile?.();
      expect(rolloutFile).toBeTruthy();
      expect(fs.existsSync(rolloutFile!)).toBe(true);
      expect(
        fs.realpathSync(rolloutFile!).startsWith(`${fs.realpathSync(profileRoot)}${path.sep}`)
      ).toBe(true);
      const content = fs.readFileSync(rolloutFile!, 'utf8');
      expect(content).toContain('Canary-L1A');
      expect(content).toContain('Ack-L1A');
    } finally {
      await session.dispose();
    }
  }, 90_000);
});

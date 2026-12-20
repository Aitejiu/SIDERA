import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { injectCodexHistory } from '../src/drivers/oar/codex-inject-history.js';
import {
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

  it('probes locally installed CLIs passively with zero model calls or tokens', async () => {
    const runtime = createRuntime();
    const results = await runtime.probeAll();

    expect(results).toHaveLength(14);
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
});

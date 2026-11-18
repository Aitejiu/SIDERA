import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const launcher = fileURLToPath(new URL('../src/mcp-stdio-launcher.ts', import.meta.url));
const target = fileURLToPath(new URL('./fixtures/mcp-launcher-target.mjs', import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync('/tmp/opencode/workbench-launcher-');
  tempDirs.push(dir);
  return dir;
}
function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}
function sha(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
async function run(mode: 'normal' | 'ignore-term') {
  const root = temp();
  const summary = path.join(root, 'target.json');
  const stateDir = path.join(root, 'state');
  const descriptorPath = path.join(root, 'descriptor.json');
  const descriptor = {
    schema: 'workbench.runtime-mcp-descriptor-v1',
    command: [
      process.execPath,
      target,
      '--summary',
      summary,
      '--mode',
      mode,
      '--tail',
      'launcher-tail-frame'
    ],
    cwd: root,
    baseEnv: ['PATH', 'HOME'],
    literalEnv: { MCP_LITERAL: '{env:SHOULD_NOT_EXPAND}' },
    secretSlots: { MCP_SECRET: 'WORKBENCH_MCP_SECRET_TEST' }
  };
  const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
  writeFileSync(descriptorPath, bytes);
  const secret = 'synthetic-launcher-secret';
  const child = spawn(
    process.execPath,
    [
      launcher,
      '--descriptor',
      descriptorPath,
      '--digest',
      createHash('sha256').update(bytes).digest('hex'),
      '--state-dir',
      stateDir,
      '--name',
      'owned-mcp-launcher-test'
    ],
    {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        WORKBENCH_MCP_SECRET_TEST: secret,
        W08_PARENT_TOKEN: 'must-not-reach-target',
        WORKBENCH_OPENCODE_MODEL_KEY: 'must-not-reach-target'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    }
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const readyDeadline = Date.now() + 1500;
  while (!existsSync(summary) && Date.now() < readyDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  child.stdin.end();
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const wait = mode === 'ignore-term' ? 3500 : 1000;
  const deadline = Date.now() + wait;
  while (!existsSync(summary) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const targetSummary = existsSync(summary)
    ? JSON.parse(readFileSync(summary, 'utf8'))
    : null;
  const state = existsSync(path.join(stateDir, 'owned-mcp-launcher-test.json'))
    ? JSON.parse(readFileSync(path.join(stateDir, 'owned-mcp-launcher-test.json'), 'utf8'))
    : null;
  return { stdout, stderr, exit, targetSummary, state, root };
}

describe('production MCP stdio launcher', () => {
  it('passes stdio through, drains the tail frame, and isolates target env', async () => {
    const result = await run('normal');
    expect(result.exit, `${result.stderr}\n${JSON.stringify(result.targetSummary)}\n${JSON.stringify(result.state)}`).toEqual({ code: 0, signal: null });
    expect(result.stdout).toContain('{"jsonrpc":"2.0","id":1,"method":"ping"}');
    expect(result.stdout).toContain('launcher-tail-frame');
    expect(result.targetSummary.literal).toBe('{env:SHOULD_NOT_EXPAND}');
    expect(result.targetSummary.secretSha256).toBe(sha('synthetic-launcher-secret'));
    expect(result.targetSummary.envNames).toEqual(
      expect.arrayContaining(['HOME', 'MCP_LITERAL', 'MCP_SECRET', 'PATH'])
    );
    expect(result.targetSummary.envNames).not.toContain('W08_PARENT_TOKEN');
    expect(result.targetSummary.envNames).not.toContain('WORKBENCH_OPENCODE_MODEL_KEY');
    expect(result.targetSummary.cwd).toBe(result.root);
    expect(result.state.phase).toBe('target_exit');
    expect(result.state.targetPid).toBe(result.targetSummary.pid);
  });

  it('escalates to SIGKILL for a target that ignores SIGTERM and stdin EOF', async () => {
    const result = await run('ignore-term');
    expect(result.exit.code).toBe(1);
    expect(result.state.targetSignal).toBe('SIGKILL');
    expect(result.state.targetPid).toBe(result.targetSummary.pid);
    expect(alive(result.state.targetPid)).toBe(false);
  }, 10_000);
});

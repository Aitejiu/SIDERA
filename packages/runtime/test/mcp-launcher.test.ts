import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { observeProcessSync } from '../src/process-observer.js';

const launcher = fileURLToPath(new URL('../src/mcp-stdio-launcher.ts', import.meta.url));
const observerSource = fileURLToPath(new URL('../src/process-observer.ts', import.meta.url));
const realMacosObserver = fileURLToPath(new URL('../dist/macos-process-observer', import.meta.url));
const target = fileURLToPath(new URL('./fixtures/mcp-launcher-target.mjs', import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'workbench-launcher-'));
  tempDirs.push(dir);
  return dir;
}
function alive(pid: number): boolean {
  return observeProcessSync(pid).status === 'alive';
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
      '--size',
      String(bytes.length),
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
  const stateFile = existsSync(stateDir)
    ? readdirSync(stateDir).filter((name) => name.endsWith('.json')).map((name) => path.join(stateDir, name))[0]
    : undefined;
  const state = stateFile === undefined ? null : JSON.parse(readFileSync(stateFile, 'utf8'));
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
    expect(result.targetSummary.cwd).toBe(realpathSync(result.root));
    expect(result.state.phase).toBe('target_exit');
    expect(result.state.targetPid).toBe(result.targetSummary.pid);
    if (process.platform === 'darwin') {
      expect(result.state.ownerIdentity).toMatchObject({
        startTicks: expect.any(String),
        cmdlineHash: expect.any(String)
      });
      expect(result.state.wrapperIdentity).toMatchObject({
        startTicks: expect.any(String),
        cmdlineHash: expect.any(String)
      });
      expect(result.state.targetIdentity).toMatchObject({
        startTicks: expect.any(String),
        cmdlineHash: expect.any(String)
      });
    }
  });

  it('rejects a descriptor whose declared size or digest does not match before spawning', async () => {
    const root = temp();
    const summary = path.join(root, 'target.json');
    const descriptorPath = path.join(root, 'descriptor.json');
    const descriptor = {
      schema: 'workbench.runtime-mcp-descriptor-v1',
      command: [process.execPath, target, '--summary', summary],
      cwd: root,
      baseEnv: ['PATH'],
      literalEnv: {},
      secretSlots: {}
    };
    const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
    writeFileSync(descriptorPath, bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const cases = [
      { size: bytes.length - 1, digest, phase: 'descriptor_size_mismatch' },
      { size: bytes.length + 1, digest, phase: 'descriptor_size_mismatch' },
      { size: bytes.length, digest: '0'.repeat(64), phase: 'descriptor_digest_mismatch' }
    ];
    for (const [index, item] of cases.entries()) {
      const stateDir = path.join(root, `state-${index}`);
      const child = spawn(
        process.execPath,
        [
          launcher,
          '--descriptor',
          descriptorPath,
          '--digest',
          item.digest,
          '--size',
          String(item.size),
          '--state-dir',
          stateDir,
          '--name',
          'owned-mcp-invalid'
        ],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' }, stdio: ['ignore', 'ignore', 'ignore'] }
      );
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      expect(exit.code).toBe(78);
      expect(existsSync(summary)).toBe(false);
      const stateFile = readdirSync(stateDir).filter((name) => name.endsWith('.json'))
        .map((name) => path.join(stateDir, name))[0];
      expect(stateFile).toBeDefined();
      const state = JSON.parse(readFileSync(stateFile!, 'utf8'));
      expect(state.phase).toBe(item.phase);
      expect(state.phase).not.toBe('target_spawn_error');
    }
  }, 10_000);

  (process.platform === 'darwin' ? it.skip : it)(
    'reports a synchronous spawn E2BIG as target_spawn_error, not a descriptor error (Linux ARG_MAX fixture)',
    async () => {
    const root = temp();
    const stateDir = path.join(root, 'state');
    const descriptorPath = path.join(root, 'descriptor.json');
    const summary = path.join(root, 'target.json');
    const marker = 'W08_E2BIG_MARKER';
    const huge = `${marker}_${'x'.repeat(512 * 1024)}`;
    const descriptor = {
      schema: 'workbench.runtime-mcp-descriptor-v1',
      command: [process.execPath, target, huge],
      cwd: root,
      baseEnv: ['PATH'],
      literalEnv: { W08_E2BIG_ENV: 'W08_E2BIG_ENV_VALUE' },
      secretSlots: {}
    };
    const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
    writeFileSync(descriptorPath, bytes);
    const child = spawn(
      process.execPath,
      [
        launcher,
        '--descriptor',
        descriptorPath,
        '--digest',
        createHash('sha256').update(bytes).digest('hex'),
        '--size',
        String(bytes.length),
        '--state-dir',
        stateDir,
        '--name',
        'owned-mcp-e2big'
      ],
      {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
        stdio: ['ignore', 'ignore', 'pipe']
      }
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exit).toEqual({ code: 127, signal: null });
    expect(existsSync(summary)).toBe(false);
    const stateFile = readdirSync(stateDir).filter((name) => name.endsWith('.json'))
      .map((name) => path.join(stateDir, name))[0];
    expect(stateFile).toBeDefined();
    const state = JSON.parse(readFileSync(stateFile!, 'utf8'));
    expect(state.phase).toBe('target_spawn_error');
    expect(state.targetPid).toBeNull();
    expect(state.targetExit).toBe(127);
    expect(JSON.stringify(state)).not.toContain(marker);
    expect(JSON.stringify(state)).not.toContain('W08_E2BIG_ENV_VALUE');
    expect(stderr).not.toContain(marker);
    expect(stderr).not.toContain('W08_E2BIG_ENV_VALUE');
  }, 10_000);

  it('enters bounded shutdown when the wrapper stdout read end disappears', async () => {
    const root = temp();
    const summary = path.join(root, 'target.json');
    const stateDir = path.join(root, 'state');
    const descriptorPath = path.join(root, 'descriptor.json');
    const descriptor = {
      schema: 'workbench.runtime-mcp-descriptor-v1',
      command: [process.execPath, target, '--summary', summary, '--mode', 'ignore-term'],
      cwd: root,
      baseEnv: ['PATH', 'HOME'],
      literalEnv: {},
      secretSlots: {}
    };
    const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
    writeFileSync(descriptorPath, bytes);
    const child = spawn(
      process.execPath,
      [
        launcher,
        '--descriptor',
        descriptorPath,
        '--digest',
        createHash('sha256').update(bytes).digest('hex'),
        '--size',
        String(bytes.length),
        '--state-dir',
        stateDir,
        '--name',
        'owned-mcp-stdout-error'
      ],
      {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
        stdio: ['pipe', 'pipe', 'ignore']
      }
    );
    const deadline = Date.now() + 2000;
    while (!existsSync(summary) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const targetSummary = JSON.parse(readFileSync(summary, 'utf8'));
    child.stdout.destroy();
    child.stdin.write('trigger-output\n');
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exit.code).toBe(1);
    expect(alive(targetSummary.pid)).toBe(false);
  }, 10_000);

  (process.platform === 'darwin' ? it.skip : it)(
    'accepts a descriptor larger than the old 64KiB limit but within the shared ABI budget (Linux ARG_MAX fixture)',
    async () => {
    const root = temp();
    const summary = path.join(root, 'target.json');
    const descriptorPath = path.join(root, 'descriptor.json');
    const literalEnv = {};
    for (let index = 0; index < 64; index += 1) {
      literalEnv[`LARGE_${index}`] = '\u0001'.repeat(16 * 1024);
    }
    const command = [process.execPath, target, '--summary', summary];
    for (let index = 0; index < 32; index += 1) {
      command.push('\u0001'.repeat(16 * 1024));
    }
    const descriptor = {
      schema: 'workbench.runtime-mcp-descriptor-v1',
      command,
      cwd: root,
      baseEnv: ['PATH'],
      literalEnv,
      secretSlots: {}
    };
    const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
    expect(bytes.length).toBeGreaterThan(8 * 1024 * 1024);
    writeFileSync(descriptorPath, bytes);
    const child = spawn(
      process.execPath,
      [
        launcher,
        '--descriptor',
        descriptorPath,
        '--digest',
        createHash('sha256').update(bytes).digest('hex'),
        '--size',
        String(bytes.length),
        '--state-dir',
        path.join(root, 'state'),
        '--name',
        'owned-mcp-large'
      ],
      { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' }, stdio: ['pipe', 'pipe', 'ignore'] }
    );
    const deadline = Date.now() + 2000;
    while (!existsSync(summary) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(existsSync(summary)).toBe(true);
    child.stdin.end();
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(exit.code).toBe(0);
  }, 10_000);

  it('escalates to SIGKILL for a target that ignores SIGTERM and stdin EOF', async () => {
    const result = await run('ignore-term');
    expect(result.exit.code).toBe(1);
    expect(result.state.targetSignal).toBe('SIGKILL');
    expect(result.state.targetPid).toBe(result.targetSummary.pid);
    expect(alive(result.state.targetPid)).toBe(false);
  }, 10_000);

  (process.platform === 'darwin' && existsSync(realMacosObserver) ? it : it.skip)(
    'keeps wrapper signal handling while an unknown target is bounded-closed',
    async () => {
      const root = temp();
      const src = path.join(root, 'src');
      const dist = path.join(root, 'dist');
      mkdirSync(src, { recursive: true });
      mkdirSync(dist, { recursive: true });
      const copiedLauncher = path.join(src, 'mcp-stdio-launcher.ts');
      const copiedObserver = path.join(src, 'process-observer.ts');
      const wrapper = path.join(dist, 'macos-process-observer');
      const real = `${wrapper}.real`;
      copyFileSync(launcher, copiedLauncher);
      copyFileSync(observerSource, copiedObserver);
      copyFileSync(realMacosObserver, real);
      chmodSync(real, 0o755);
      writeFileSync(wrapper, `#!/bin/sh
real='${real}'
if [ "$1" = "--self-test" ]; then
  out=$("$real" "$@")
  status=$?
  printf '%s\n' "$out"
  exit $status
fi
if [ "$1" = "--pid" ]; then
  out=$("$real" "$@")
  case "$out" in
    *'"argvCount":101'*)
      i=0
      while [ "$i" -lt 200000 ]; do i=$((i+1)); done
      printf '{"schema":"workbench.macos-process-observer/1","mode":"sample","pid":%s,"status":"unknown","verdict":"unknown","error":"synthetic_unknown"}\n' "$2";;
    *) printf '%s\n' "$out";;
  esac
  exit 0
fi
exit 64
`);
      chmodSync(wrapper, 0o755);
      const stateDir = path.join(root, 'state');
      const customTarget = path.join(root, 'target.sh');
      const termLog = path.join(root, 'term.log');
      writeFileSync(customTarget, `#!/bin/sh
trap 'echo term >> "${termLog}"' TERM
while :; do :; done
`);
      chmodSync(customTarget, 0o755);
      const descriptorPath = path.join(root, 'descriptor.json');
      const descriptor = {
        schema: 'workbench.runtime-mcp-descriptor-v1',
        command: [
          customTarget,
          ...Array.from({ length: 99 }, () => 'x')
        ],
        cwd: root,
        baseEnv: ['PATH', 'HOME'],
        literalEnv: {},
        secretSlots: {}
      };
      const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`);
      writeFileSync(descriptorPath, bytes);
      const child = spawn(
        process.execPath,
        [
          copiedLauncher,
          '--descriptor',
          descriptorPath,
          '--digest',
          createHash('sha256').update(bytes).digest('hex'),
          '--size',
          String(bytes.length),
          '--state-dir',
          stateDir,
          '--name',
          'w09-unknown-target'
        ],
        { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' }, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      let state: any = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (existsSync(stateDir)) {
          for (const name of readdirSync(stateDir).filter((item) => item.endsWith('.json'))) {
            try {
              const candidate = JSON.parse(readFileSync(path.join(stateDir, name), 'utf8'));
              if (candidate.phase === 'target_identity_unavailable') state = candidate;
            } catch {
              // atomic state replacement
            }
          }
        }
        if (state !== null) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(state, 'unknown target state').not.toBeNull();
      expect(state.targetPid).toBeDefined();
      process.kill(child.pid!, 'SIGTERM');
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      expect(exit.signal).toBeNull();
      expect(observeProcessSync(state.targetPid).status).toBe('exited');
      expect(alive(child.pid!)).toBe(false);
      const termLines = existsSync(termLog)
        ? readFileSync(termLog, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(termLines).toBe(1);
    },
    10_000
  );
});

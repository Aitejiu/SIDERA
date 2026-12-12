import { spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildDescriptorEnv,
  DEFAULT_DAEMON_TIMEOUT_SEC,
  getDaemonStatus,
  installDaemon,
  quoteSystemdExecArg,
  readDaemonLogs,
  redactDaemonSecrets,
  renderLaunchdPlist,
  renderSystemdUnit,
  restartDaemon,
  startDaemon,
  stopDaemon,
  uninstallDaemon,
  validateDaemonTimeoutSec,
  type DaemonCommandResult,
  type DaemonCommandRunner
} from '../src/cli/daemon.js';
import { readRuntimeEndpoint, writeRuntimeEndpointArtifacts } from '../src/cli/endpoint.js';
import { parseCliArgs } from '../src/cli/parser.js';
import { runSideraCli } from '../src/cli/runner.js';
import { buildAgentContextPayload, CLI_COMMAND_SPECS } from '../src/cli/specs.js';

const tempDirs: string[] = [];
const spawnedPids: number[] = [];
const serverDistMain = fileURLToPath(new URL('../dist/main.js', import.meta.url));

function temporaryDirectory(prefix = 'sidera-cli-m3-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackPid(pid: number | null | undefined): void {
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 1) {
    spawnedPids.push(pid);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function execCli(
  argv: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly platform?: NodeJS.Platform;
    readonly homeDir?: string;
    readonly uid?: number;
    readonly fetch?: typeof fetch;
    readonly daemonCommandRunner?: DaemonCommandRunner;
  } = {}
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = '';
  let stderr = '';
  const code = await runSideraCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    ...(options.uid === undefined ? {} : { uid: options.uid }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.daemonCommandRunner === undefined
      ? {}
      : { daemonCommandRunner: options.daemonCommandRunner })
  });
  return { code, stdout, stderr };
}

function parseJsonStream(text: string): Record<string, unknown> {
  return JSON.parse(text.trim()) as Record<string, unknown>;
}

afterEach(async () => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    const deadline = Date.now() + 3000;
    while (isPidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI-M3 Daemon Lifecycle, Descriptor Hardening & Safe Process Control', () => {
  it('registers all 7 daemon commands in CLI_COMMAND_SPECS, agent-context, and sidera-cli guide with strict usage validation', async () => {
    const daemonSpecs = CLI_COMMAND_SPECS.filter((s) => s.command.startsWith('daemon '));
    expect(daemonSpecs.map((s) => s.command)).toEqual([
      'daemon status',
      'daemon install',
      'daemon uninstall',
      'daemon start',
      'daemon stop',
      'daemon restart',
      'daemon logs'
    ]);

    const readOnly = new Set(['daemon status', 'daemon logs']);
    for (const spec of daemonSpecs) {
      expect(spec.mutating).toBe(!readOnly.has(spec.command));
      expect(spec.planAllowed).toBe(readOnly.has(spec.command));
      expect(spec.ownerOnly === true).toBe(!readOnly.has(spec.command));
    }

    expect(DEFAULT_DAEMON_TIMEOUT_SEC).toBe(30);
    expect(validateDaemonTimeoutSec(undefined)).toBe(30);
    for (const timeoutCmd of ['daemon start', 'daemon stop', 'daemon restart']) {
      const spec = daemonSpecs.find((s) => s.command === timeoutCmd);
      const timeoutFlag = spec?.flags.find((f) => f.name === '--timeout');
      expect(timeoutFlag?.description).toContain('default 30');
    }

    type ContextCommandProjection = {
      readonly path: string;
      readonly mutating: boolean;
      readonly planAllowed: boolean;
      readonly ownerOnly: boolean;
      readonly allowed: boolean;
    };
    const mutDaemonCmds = [
      'daemon install',
      'daemon uninstall',
      'daemon start',
      'daemon stop',
      'daemon restart'
    ] as const;

    // Plan-mode agent_session blocks mutating daemon commands as ownerOnly & !planAllowed
    const planAgentCtx = buildAgentContextPayload({
      caller: { mode: 'agent_session', permissionMode: 'plan', orchestrationDepth: 0 },
      baseUrl: 'http://127.0.0.1:4519'
    });
    const planMap = new Map(
      (planAgentCtx.commands as ContextCommandProjection[]).map((c) => [c.path, c])
    );
    expect(planMap.get('daemon status')?.allowed).toBe(true);
    expect(planMap.get('daemon status')?.ownerOnly).toBe(false);
    expect(planMap.get('daemon logs')?.allowed).toBe(true);
    expect(planMap.get('daemon logs')?.ownerOnly).toBe(false);
    for (const mutCmd of mutDaemonCmds) {
      expect(planMap.get(mutCmd)?.mutating).toBe(true);
      expect(planMap.get(mutCmd)?.planAllowed).toBe(false);
      expect(planMap.get(mutCmd)?.ownerOnly).toBe(true);
      expect(planMap.get(mutCmd)?.allowed).toBe(false);
    }

    // Non-plan agent_session (full-access / auto) STILL projects all 5 ownerOnly daemon mutations as allowed: false
    for (const permissionMode of ['full-access', 'auto'] as const) {
      const agentCtx = buildAgentContextPayload({
        caller: { mode: 'agent_session', permissionMode, orchestrationDepth: 0 },
        baseUrl: 'http://127.0.0.1:4519'
      });
      const agentMap = new Map(
        (agentCtx.commands as ContextCommandProjection[]).map((c) => [c.path, c])
      );
      expect(agentMap.get('daemon status')?.allowed).toBe(true);
      expect(agentMap.get('daemon logs')?.allowed).toBe(true);
      expect(agentMap.get('chat send')?.allowed).toBe(true);
      expect(agentMap.get('chat send')?.ownerOnly).toBe(false);
      for (const mutCmd of mutDaemonCmds) {
        expect(agentMap.get(mutCmd)?.ownerOnly).toBe(true);
        expect(agentMap.get(mutCmd)?.allowed).toBe(false);
      }
    }

    // local_owner retains allowed: true for ownerOnly daemon commands
    const ownerCtx = buildAgentContextPayload({
      caller: { mode: 'local_owner', orchestrationDepth: 0 },
      baseUrl: 'http://127.0.0.1:4519'
    });
    const ownerMap = new Map(
      (ownerCtx.commands as ContextCommandProjection[]).map((c) => [c.path, c])
    );
    for (const mutCmd of mutDaemonCmds) {
      expect(ownerMap.get(mutCmd)?.ownerOnly).toBe(true);
      expect(ownerMap.get(mutCmd)?.allowed).toBe(true);
    }

    const skillsRes = await execCli(['skills', 'get', 'sidera-cli', '--json']);
    expect(skillsRes.code).toBe(0);
    const guideData = parseJsonStream(skillsRes.stdout).data as { content: string };
    expect(guideData.content).toContain('sidera daemon status');
    expect(guideData.content).toContain('sidera daemon logs');
    expect(guideData.content).toContain('daemon_owner_only');

    const helpRes = await execCli(['daemon', '--help', '--json']);
    expect(helpRes.code).toBe(0);
    expect(parseJsonStream(helpRes.stdout).data).toMatchObject({
      topic: 'daemon',
      help: expect.stringContaining('daemon install')
    });

    const root = temporaryDirectory('sidera-m3-usage-');
    const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root };
    const invalidInvocations: Array<readonly string[]> = [
      ['daemon', 'install', '--label', '../bad', '--json'],
      ['daemon', 'install', '--label', 'nodots', '--json'],
      ['daemon', 'install', '--label', `com.${'a'.repeat(130)}`, '--json'],
      ['daemon', 'install', '--host', '0.0.0.0', '--json'],
      ['daemon', 'start', '--host', 'evil.example', '--json'],
      ['daemon', 'start', '--port', '70000', '--json'],
      ['daemon', 'start', '--port', '-1', '--json'],
      ['daemon', 'start', '--mode', 'forked', '--json'],
      ['daemon', 'start', '--timeout', '0', '--json'],
      ['daemon', 'logs', '--lines', '0', '--json'],
      ['daemon', 'logs', '--lines', '2001', '--json'],
      ['daemon', 'logs', '--lines', '1.5', '--json'],
      ['daemon', 'logs', '--stream', 'all', '--json'],
      ['daemon', 'status', 'unexpected-arg', '--json']
    ];
    for (const argv of invalidInvocations) {
      const parsed = parseCliArgs(argv);
      expect(parsed).toBeDefined();
      const res = await execCli([...argv, '--data-dir', root], { env: cleanEnv });
      expect(res.code, `Expected exit 2 for ${argv.join(' ')}: ${res.stderr}`).toBe(2);
      const err = parseJsonStream(res.stderr).error as { code: string };
      expect(err.code).toBe('cli_usage_error');
    }
  });

  it('blocks daemon install/uninstall/start/stop/restart with daemon_owner_only (403 / exit 1) in managed agent sessions while allowing read-only status & logs without leaking secrets', async () => {
    const sandbox = temporaryDirectory('sidera-m3-guard-');
    const dataDir = path.join(sandbox, 'data');
    const svcDir = path.join(sandbox, 'LaunchAgents');
    const logsDir = path.join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(logsDir, 'daemon.out.log'),
      [
        'booted with caller SIDERA_CALLER_TOKEN=agent-secret-token-xyz',
        'request header x-sidera-cli-token: my-cli-secret-token',
        'proxy url http://alice:superpass123@127.0.0.1:7897 ready',
        JSON.stringify({
          level: 30,
          localCliToken: 'historical-pino-cli-token-secret',
          'x-sidera-cli-token': 'pino-hdr-tok-secret',
          SIDERA_CALLER_TOKEN: 'sidera-v1.eyJ2IjoxfQ.PinoSig_778899',
          api_key: 'pino-api-key-secret',
          password: 'pino-password-secret'
        })
      ].join('\n') + '\n',
      { mode: 0o600 }
    );

    const mockCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const runner: DaemonCommandRunner = async (cmd, args) => {
      mockCalls.push({ cmd, args });
      return { code: 0, stdout: '', stderr: '' };
    };

    const agentEnvs: Array<Record<string, string>> = [
      { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox, SIDERA_CALLER_TOKEN: 'tok-agent-1' },
      { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox, SIDERA_EXECUTION_ID: 'exec-123' },
      { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox, SIDERA_DISPATCH_ID: 'dsp_abc' },
      { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox, SIDERA_SHARED_CALLER_DIR: path.join(sandbox, 'leases') }
    ];

    for (const agentEnv of agentEnvs) {
      for (const mutCmd of ['install', 'uninstall', 'start', 'stop', 'restart']) {
        const res = await execCli(
          ['daemon', mutCmd, '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
          {
            env: agentEnv,
            homeDir: sandbox,
            platform: 'darwin',
            daemonCommandRunner: runner
          }
        );
        expect(res.code).toBe(1);
        const body = parseJsonStream(res.stderr);
        expect(body).toMatchObject({
          ok: false,
          error: {
            code: 'daemon_owner_only',
            httpStatus: 403
          }
        });
      }
    }
    expect(mockCalls).toEqual([]);
    expect(existsSync(svcDir)).toBe(false);

    // Read-only status & logs remain allowed under agent session and redact all secrets.
    const statusRes = await execCli(
      ['daemon', 'status', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      {
        env: agentEnvs[0],
        homeDir: sandbox,
        platform: 'darwin',
        daemonCommandRunner: runner
      }
    );
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).not.toContain('agent-secret-token');
    expect(statusRes.stdout).not.toContain('tok-agent-1');
    expect(parseJsonStream(statusRes.stdout)).toMatchObject({
      ok: true,
      data: { running: false, mode: 'stopped', installed: false }
    });

    const logsRes = await execCli(
      ['daemon', 'logs', '--data-dir', dataDir, '--lines', '20', '--stream', 'stdout', '--json'],
      {
        env: agentEnvs[0],
        homeDir: sandbox,
        platform: 'darwin'
      }
    );
    expect(logsRes.code).toBe(0);
    expect(logsRes.stdout).not.toContain('agent-secret-token-xyz');
    expect(logsRes.stdout).not.toContain('my-cli-secret-token');
    expect(logsRes.stdout).not.toContain('superpass123');
    expect(logsRes.stdout).not.toContain('alice:');
    expect(logsRes.stdout).not.toContain('historical-pino-cli-token-secret');
    expect(logsRes.stdout).not.toContain('pino-hdr-tok-secret');
    expect(logsRes.stdout).not.toContain('PinoSig_778899');
    expect(logsRes.stdout).not.toContain('pino-api-key-secret');
    expect(logsRes.stdout).not.toContain('pino-password-secret');
    expect(logsRes.stdout).toContain('[REDACTED]');
  });

  it('escapes XML and systemd specifiers safely, handles spaces in paths, strips non-loopback or credentialed proxy URLs, and omits host API keys', () => {
    const sandbox = temporaryDirectory('sidera-m3-render-');
    const spacedDataDir = path.join(sandbox, 'Application Support', 'SIDERA & "Core" <1> \'x\' %h');
    const logsDir = path.join(spacedDataDir, 'logs');
    const descEnv = buildDescriptorEnv({
      dataDir: spacedDataDir,
      host: '127.0.0.1',
      port: 4519,
      homeDir: sandbox,
      env: {
        PATH: '/usr/local/bin:/usr/bin',
        OPENAI_API_KEY: 'sk-should-never-enter-descriptor-123456',
        SIDERA_CALLER_TOKEN: 'caller-tok-should-never-enter',
        HTTP_PROXY: 'http://alice:topsecret@127.0.0.1:7897',
        HTTPS_PROXY: 'http://127.0.0.1:7897',
        ALL_PROXY: 'http://proxy.remote.example:8080',
        NO_PROXY: 'localhost,127.0.0.1'
      }
    });

    expect(descEnv.OPENAI_API_KEY).toBeUndefined();
    expect(descEnv.SIDERA_CALLER_TOKEN).toBeUndefined();
    expect(descEnv.HTTP_PROXY).toBeUndefined();
    expect(descEnv.ALL_PROXY).toBeUndefined();
    expect(descEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7897');
    expect(descEnv.NO_PROXY).toBe('localhost,127.0.0.1');

    const plist = renderLaunchdPlist({
      label: 'com.sidera.test-daemon',
      programArguments: ['/usr/bin/node', serverDistMain, 'serve', '--data-dir', spacedDataDir],
      env: descEnv,
      workingDirectory: sandbox,
      stdoutLogPath: path.join(logsDir, 'daemon.out.log'),
      stderrLogPath: path.join(logsDir, 'daemon.err.log')
    });
    expect(plist).toContain('<key>SideraManaged</key>');
    expect(plist).toContain('&amp;');
    expect(plist).toContain('&lt;1&gt;');
    expect(plist).toContain('&quot;Core&quot;');
    expect(plist).toContain('&apos;x&apos;');
    expect(plist).not.toContain('alice');
    expect(plist).not.toContain('topsecret');
    expect(plist).not.toContain('sk-should-never-enter-descriptor');
    expect(plist).not.toContain('proxy.remote.example');
    expect(plist).toContain('http://127.0.0.1:7897');

    const unit = renderSystemdUnit({
      label: 'com.sidera.test-daemon',
      programArguments: ['/usr/bin/node', '/opt/$HOME/sidera dir/main.js', 'serve', '--data-dir', spacedDataDir],
      env: descEnv,
      workingDirectory: sandbox,
      stdoutLogPath: path.join(logsDir, 'daemon.out.log'),
      stderrLogPath: path.join(logsDir, 'daemon.err.log')
    });
    expect(unit).toContain('# Managed by SIDERA');
    expect(unit).toContain('%%h');
    expect(unit).toContain('"/opt/$$HOME/sidera dir/main.js"');
    expect(quoteSystemdExecArg('/var/$USER/bin')).toBe('"/var/$$USER/bin"');
    expect(unit).toContain('Environment="SIDERA_DATA_DIR=');
    expect(unit).not.toContain('topsecret');
    expect(unit).not.toContain('OPENAI_API_KEY');

    const redacted = redactDaemonSecrets(
      'Authorization: Bearer my-bearer-token-99 http://bob:pw99@localhost:8080 tok=abc123def',
      ['abc123def']
    );
    expect(redacted).not.toContain('my-bearer-token-99');
    expect(redacted).not.toContain('pw99');
    expect(redacted).not.toContain('bob:');
    expect(redacted).not.toContain('abc123def');
    expect(redacted).toContain('[REDACTED]');

    // Pino structured JSON key-value redaction and standalone sidera-v1 token redaction
    const pinoLine = JSON.stringify({
      level: 30,
      msg: 'incoming request',
      localCliToken: 'old-round-local-cli-token-secret',
      'x-sidera-cli-token': 'json-header-token-secret',
      SIDERA_CALLER_TOKEN: 'sidera-v1.eyJ2IjoxLCJtb2RlIjoiYWdlbnRfc2Vzc2lvbiJ9.AbCdEf_1234567890',
      api_key: 'ak_json_secret_999',
      secret: 'json-secret-val',
      password: 'json-password-val',
      note: 'leaked raw sidera-v1.eyJ2IjoxfQ.StandaloneSig_987654 in trace'
    });
    const redactedPino = redactDaemonSecrets(pinoLine);
    expect(redactedPino).not.toContain('old-round-local-cli-token-secret');
    expect(redactedPino).not.toContain('json-header-token-secret');
    expect(redactedPino).not.toContain('AbCdEf_1234567890');
    expect(redactedPino).not.toContain('ak_json_secret_999');
    expect(redactedPino).not.toContain('json-secret-val');
    expect(redactedPino).not.toContain('json-password-val');
    expect(redactedPino).not.toContain('StandaloneSig_987654');
    expect(redactedPino).toContain('[REDACTED]');
  });

  it('refuses symlinks for serviceDir, descriptor target, logs dir, and log files with 403 daemon_symlink_refused', async () => {
    const sandbox = realpathSync(temporaryDirectory('sidera-m3-sym-'));
    const dataDir = path.join(sandbox, 'data');
    const cleanEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: sandbox };
    const noopRunner: DaemonCommandRunner = async () => ({ code: 0, stdout: '', stderr: '' });

    // 1) Symlinked service directory
    const realTargetDir = path.join(sandbox, 'real-dir');
    const symServiceDir = path.join(sandbox, 'sym-services');
    mkdirSync(realTargetDir, { recursive: true });
    symlinkSync(realTargetDir, symServiceDir);
    await expect(
      installDaemon(
        { dataDir, homeDir: sandbox, env: cleanEnv, platform: 'darwin', uid: 501, commandRunner: noopRunner },
        { serviceDir: symServiceDir, host: '127.0.0.1', port: 0, start: false }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });

    // 2) Symlinked plist file inside regular service directory
    const regularSvcDir = path.join(sandbox, 'LaunchAgents');
    mkdirSync(regularSvcDir, { recursive: true });
    const decoyPlist = path.join(sandbox, 'decoy.plist');
    writeFileSync(decoyPlist, 'decoy', 'utf8');
    const plistSymPath = path.join(regularSvcDir, 'com.sidera.daemon.plist');
    symlinkSync(decoyPlist, plistSymPath);
    await expect(
      installDaemon(
        { dataDir, homeDir: sandbox, env: cleanEnv, platform: 'darwin', uid: 501, commandRunner: noopRunner },
        { serviceDir: regularSvcDir, host: '127.0.0.1', port: 0, start: false }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });
    await expect(
      uninstallDaemon(
        { dataDir, homeDir: sandbox, env: cleanEnv, platform: 'darwin', uid: 501, commandRunner: noopRunner },
        { serviceDir: regularSvcDir }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });
    expect(readFileSync(decoyPlist, 'utf8')).toBe('decoy');
    expect(existsSync(dataDir)).toBe(false);

    // 3) Symlinked daemon.out.log rejected on install (ensureLogsReadyForWrite), detached start, and logs read
    const symLogDataDir = path.join(sandbox, 'data-log-sym');
    const logsDir = path.join(symLogDataDir, 'logs');
    mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const decoyLog = path.join(sandbox, 'decoy.log');
    writeFileSync(decoyLog, 'keep\n', 'utf8');
    symlinkSync(decoyLog, path.join(logsDir, 'daemon.out.log'));
    const installSvcDir = path.join(sandbox, 'InstallAgents');
    await expect(
      installDaemon(
        {
          dataDir: symLogDataDir,
          homeDir: sandbox,
          env: cleanEnv,
          platform: 'darwin',
          uid: 501,
          commandRunner: noopRunner
        },
        { serviceDir: installSvcDir, host: '127.0.0.1', port: 0, start: false }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });
    expect(existsSync(path.join(installSvcDir, 'com.sidera.daemon.plist'))).toBe(false);
    await expect(
      startDaemon(
        { dataDir: symLogDataDir, homeDir: sandbox, env: cleanEnv, platform: 'darwin' },
        { mode: 'detached', host: '127.0.0.1', port: 0 }
      )
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });
    await expect(
      readDaemonLogs({ dataDir: symLogDataDir, homeDir: sandbox, env: cleanEnv, platform: 'darwin' }, { stream: 'stdout' })
    ).rejects.toMatchObject({ statusCode: 403, code: 'daemon_symlink_refused' });
    expect(readFileSync(decoyLog, 'utf8')).toBe('keep\n');
  });

  it('exercises mock launchd (macOS) and systemd --user (Linux) install, status, start, restart, and uninstall without touching host LaunchAgents or systemd', async () => {
    // A) macOS launchd supervisor flow (fresh install, reload re-install, idempotent start, restart & fallback, uninstall)
    const macBox = realpathSync(temporaryDirectory('sidera-m3-launchd-'));
    const macDataDir = path.join(macBox, 'Application Support', 'SIDERA');
    const macSvcDir = path.join(macBox, 'LaunchAgents');
    const macEnv = { PATH: '/usr/local/bin:/usr/bin', HOME: macBox };
    // Live child process used to verify SIDERA PID identity on idempotent supervisor start
    const fakeMacDaemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    });
    trackPid(fakeMacDaemon.pid);
    expect(fakeMacDaemon.pid).toBeDefined();

    let launchdLoaded = false;
    let launchdRunningPid: number | null = null;
    let failKickstartKillOnce = false;
    const launchdCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const launchdRunner: DaemonCommandRunner = async (cmd, args): Promise<DaemonCommandResult> => {
      launchdCalls.push({ cmd, args });
      if (cmd === 'ps') {
        if (args.includes(String(fakeMacDaemon.pid))) {
          return { code: 0, stdout: `${process.execPath} ${serverDistMain} serve\n`, stderr: '' };
        }
        return { code: 1, stdout: '', stderr: '' };
      }
      if (cmd !== 'launchctl') return { code: 1, stdout: '', stderr: 'unexpected command' };
      const sub = args[0];
      if (sub === 'print') {
        if (!launchdLoaded) {
          return { code: 113, stdout: '', stderr: 'Could not find service' };
        }
        return {
          code: 0,
          stdout:
            launchdRunningPid !== null
              ? `state = running\npid = ${launchdRunningPid}\n`
              : 'state = not running\n',
          stderr: ''
        };
      }
      if (sub === 'enable') return { code: 0, stdout: '', stderr: '' };
      if (sub === 'bootstrap') {
        launchdLoaded = true;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sub === 'kickstart') {
        if (args[1] === '-k' && failKickstartKillOnce) {
          failKickstartKillOnce = false;
          return { code: 1, stdout: '', stderr: 'kickstart failed' };
        }
        launchdRunningPid = fakeMacDaemon.pid!;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (sub === 'bootout') {
        if (!launchdLoaded) return { code: 3, stdout: '', stderr: 'No such process' };
        launchdLoaded = false;
        launchdRunningPid = null;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const macInstall = await installDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, port: 4519, host: '127.0.0.1', start: true }
    );
    expect(macInstall.supervisor).toBe('launchd');
    expect(macInstall.started).toBe(true);
    expect(existsSync(macInstall.serviceFilePath)).toBe(true);
    expect(statSync(macInstall.serviceFilePath).mode & 0o777).toBe(0o644);
    expect(statSync(path.join(macDataDir, 'logs')).mode & 0o777).toBe(0o700);
    expect(statSync(macInstall.stdoutLogPath).mode & 0o777).toBe(0o600);
    // Fresh install calls launchctl enable exactly ONCE, then bootstrap and kickstart -k
    expect(launchdCalls.filter((c) => c.args[0] === 'enable')).toHaveLength(1);
    expect(launchdCalls.map((c) => c.args[0])).toEqual(['print', 'enable', 'bootstrap', 'kickstart']);

    // Re-install with updated port while already loaded MUST bootout -> enable -> bootstrap -> kickstart -k
    const beforeReinstall = launchdCalls.length;
    const macReinstall = await installDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, port: 4520, host: '127.0.0.1', start: true }
    );
    expect(macReinstall.port).toBe(4520);
    expect(readFileSync(macReinstall.serviceFilePath, 'utf8')).toContain('<string>4520</string>');
    const reinstallVerbs = launchdCalls.slice(beforeReinstall).map((c) => c.args[0]);
    expect(reinstallVerbs).toEqual(['print', 'bootout', 'enable', 'bootstrap', 'kickstart']);
    expect(launchdCalls.slice(beforeReinstall).filter((c) => c.args[0] === 'enable')).toHaveLength(1);

    // Idempotent start while loaded AND running with verified PID returns alreadyRunning without bootout/kickstart
    const beforeIdempotentStart = launchdCalls.length;
    const macIdempotentStart = await startDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, mode: 'supervisor' }
    );
    expect(macIdempotentStart).toMatchObject({
      running: true,
      started: false,
      alreadyRunning: true,
      mode: 'supervisor',
      pid: fakeMacDaemon.pid
    });
    const idempotentCmds = launchdCalls
      .slice(beforeIdempotentStart)
      .filter((c) => c.cmd === 'launchctl')
      .map((c) => c.args[0]);
    expect(idempotentCmds).toEqual(['print']);

    // Loaded but NOT running: startDaemon runs kickstart (without -k) and NEVER bootout
    launchdRunningPid = null;
    const beforeStartLoadedIdle = launchdCalls.length;
    const macStartLoadedIdle = await startDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, mode: 'supervisor' }
    );
    expect(macStartLoadedIdle).toMatchObject({ running: true, started: true, alreadyRunning: false });
    const startLoadedIdleLaunchctl = launchdCalls
      .slice(beforeStartLoadedIdle)
      .filter((c) => c.cmd === 'launchctl');
    expect(startLoadedIdleLaunchctl.map((c) => c.args[0])).toEqual(['print', 'enable', 'kickstart']);
    expect(startLoadedIdleLaunchctl.some((c) => c.args.includes('-k'))).toBe(false);
    expect(startLoadedIdleLaunchctl.some((c) => c.args[0] === 'bootout')).toBe(false);

    // Not loaded yet (installed plist, launchctl print returns 113): startDaemon runs bootstrap + kickstart (no -k, no bootout)
    launchdLoaded = false;
    launchdRunningPid = null;
    const beforeStartUnloaded = launchdCalls.length;
    const macStartUnloaded = await startDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, mode: 'supervisor' }
    );
    expect(macStartUnloaded).toMatchObject({ running: true, started: true, alreadyRunning: false });
    const startUnloadedLaunchctl = launchdCalls
      .slice(beforeStartUnloaded)
      .filter((c) => c.cmd === 'launchctl');
    expect(startUnloadedLaunchctl.map((c) => c.args[0])).toEqual(['print', 'enable', 'bootstrap', 'kickstart']);
    expect(startUnloadedLaunchctl.some((c) => c.args.includes('-k'))).toBe(false);
    expect(startUnloadedLaunchctl.some((c) => c.args[0] === 'bootout')).toBe(false);

    // Restart while loaded executes kickstart -k
    const beforeRestart = launchdCalls.length;
    const macRestart = await restartDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, mode: 'auto' }
    );
    expect(macRestart.mode).toBe('supervisor');
    const restartSlice = launchdCalls.slice(beforeRestart);
    expect(restartSlice.some((c) => c.args[0] === 'kickstart' && c.args[1] === '-k')).toBe(true);
    expect(restartSlice.some((c) => c.args[0] === 'bootout')).toBe(false);

    // Restart fallback: when kickstart -k fails, falls back to bootout + bootstrap + kickstart
    failKickstartKillOnce = true;
    const beforeFallbackRestart = launchdCalls.length;
    await restartDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir, mode: 'supervisor' }
    );
    expect(launchdCalls.slice(beforeFallbackRestart).map((c) => c.args[0])).toEqual([
      'print',
      'enable',
      'kickstart',
      'bootout',
      'bootstrap',
      'kickstart'
    ]);

    const macUninstall = await uninstallDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir }
    );
    expect(macUninstall.removed).toBe(true);
    expect(existsSync(macInstall.serviceFilePath)).toBe(false);
    expect(launchdLoaded).toBe(false);
    const macUninstallAgain = await uninstallDaemon(
      { dataDir: macDataDir, homeDir: macBox, env: macEnv, platform: 'darwin', uid: 501, commandRunner: launchdRunner },
      { serviceDir: macSvcDir }
    );
    expect(macUninstallAgain.alreadyUninstalled).toBe(true);

    // B) Linux systemd --user supervisor flow (fresh start, active re-install -> restart, idempotent start, unlink-before-daemon-reload)
    const linuxBox = realpathSync(temporaryDirectory('sidera-m3-systemd-'));
    const linuxDataDir = path.join(linuxBox, 'data');
    const linuxSvcDir = path.join(linuxBox, 'systemd-user');
    const linuxEnv = { PATH: '/usr/bin:/bin', HOME: linuxBox };
    let systemdActive = false;
    let serviceFileExistedDuringUninstallReload: boolean | null = null;
    let trackingUninstallReload = false;
    const systemdCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const systemdRunner: DaemonCommandRunner = async (cmd, args): Promise<DaemonCommandResult> => {
      systemdCalls.push({ cmd, args });
      if (cmd !== 'systemctl') return { code: 1, stdout: '', stderr: 'unexpected command' };
      const joined = args.join(' ');
      if (trackingUninstallReload && joined.includes('daemon-reload')) {
        serviceFileExistedDuringUninstallReload = existsSync(
          path.join(linuxSvcDir, 'com.sidera.daemon.service')
        );
      }
      if (joined.includes('enable --now') || joined.includes(' start ') || joined.includes(' restart ')) {
        systemdActive = true;
      } else if (joined.includes('disable --now') || joined.includes(' stop ')) {
        systemdActive = false;
      } else if (joined.includes('is-active')) {
        return { code: systemdActive ? 0 : 3, stdout: systemdActive ? 'active\n' : 'inactive\n', stderr: '' };
      } else if (joined.includes('MainPID')) {
        return { code: 0, stdout: systemdActive ? '54321\n' : '0\n', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };

    const linuxInstall = await installDaemon(
      { dataDir: linuxDataDir, homeDir: linuxBox, env: linuxEnv, platform: 'linux', commandRunner: systemdRunner },
      { serviceDir: linuxSvcDir, host: '127.0.0.1', port: 4519, start: true }
    );
    expect(linuxInstall.supervisor).toBe('systemd');
    expect(existsSync(linuxInstall.serviceFilePath)).toBe(true);
    expect(systemdCalls.map((c) => c.args[1])).toEqual(['is-active', 'daemon-reload', 'enable', 'start']);

    // Re-install while already active MUST run daemon-reload -> enable -> restart (not no-op enable --now)
    const beforeLinuxReinstall = systemdCalls.length;
    const linuxReinstall = await installDaemon(
      { dataDir: linuxDataDir, homeDir: linuxBox, env: linuxEnv, platform: 'linux', commandRunner: systemdRunner },
      { serviceDir: linuxSvcDir, host: '127.0.0.1', port: 4521, start: true }
    );
    expect(linuxReinstall.port).toBe(4521);
    expect(readFileSync(linuxReinstall.serviceFilePath, 'utf8')).toContain('--port 4521');
    expect(systemdCalls.slice(beforeLinuxReinstall).map((c) => c.args[1])).toEqual([
      'is-active',
      'daemon-reload',
      'enable',
      'restart'
    ]);

    // Idempotent Linux start when active AND healthy returns alreadyRunning without systemctl start
    writeRuntimeEndpointArtifacts({
      dataDir: linuxDataDir,
      pid: 54321,
      host: '127.0.0.1',
      port: 4521,
      baseUrl: 'http://127.0.0.1:4521',
      localCliToken: 'linux-mock-cli-token',
      startedAt: '2026-12-13T00:00:00.000Z',
      serverEntrypoint: serverDistMain
    });
    const healthyFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ service: 'sidera', status: 'ok', version: '0.1.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    const beforeLinuxStart = systemdCalls.length;
    const linuxIdempotentStart = await startDaemon(
      {
        dataDir: linuxDataDir,
        homeDir: linuxBox,
        env: linuxEnv,
        platform: 'linux',
        commandRunner: systemdRunner,
        fetch: healthyFetch
      },
      { serviceDir: linuxSvcDir, mode: 'supervisor' }
    );
    expect(linuxIdempotentStart).toMatchObject({
      running: true,
      started: false,
      alreadyRunning: true,
      mode: 'supervisor'
    });
    expect(
      systemdCalls.slice(beforeLinuxStart).some((c) => c.args.includes('start'))
    ).toBe(false);

    const linuxStatus = await getDaemonStatus({
      dataDir: linuxDataDir,
      homeDir: linuxBox,
      env: linuxEnv,
      platform: 'linux',
      commandRunner: systemdRunner,
      fetch: healthyFetch
    }, { serviceDir: linuxSvcDir });
    expect(linuxStatus.installed).toBe(true);
    expect(linuxStatus.loaded).toBe(true);
    expect(linuxStatus.managed).toBe(true);
    expect(linuxStatus.mode).toBe('supervisor');

    // Linux uninstall MUST unlink .service BEFORE calling systemctl --user daemon-reload
    trackingUninstallReload = true;
    const linuxUninstall = await uninstallDaemon(
      { dataDir: linuxDataDir, homeDir: linuxBox, env: linuxEnv, platform: 'linux', commandRunner: systemdRunner },
      { serviceDir: linuxSvcDir }
    );
    expect(linuxUninstall.removed).toBe(true);
    expect(existsSync(linuxInstall.serviceFilePath)).toBe(false);
    expect(serviceFileExistedDuringUninstallReload).toBe(false);
    expect(systemdActive).toBe(false);

    // C) Unsupported platform & local non-HTTP errors omit invalid httpStatus: 1 in --json output (exit code stays 1)
    const unsupportedRes = await execCli(
      ['daemon', 'install', '--data-dir', linuxDataDir, '--service-dir', linuxSvcDir, '--no-start', '--json'],
      { env: linuxEnv, homeDir: linuxBox, platform: 'win32', daemonCommandRunner: systemdRunner }
    );
    expect(unsupportedRes.code).toBe(1);
    const unsupportedErr = parseJsonStream(unsupportedRes.stderr).error as Record<string, unknown>;
    expect(unsupportedErr.code).toBe('daemon_supervisor_unsupported');
    expect('httpStatus' in unsupportedErr).toBe(false);

    const notInstalledRes = await execCli(
      ['daemon', 'start', '--mode', 'supervisor', '--data-dir', linuxDataDir, '--service-dir', linuxSvcDir, '--json'],
      { env: linuxEnv, homeDir: linuxBox, platform: 'linux', daemonCommandRunner: systemdRunner }
    );
    expect(notInstalledRes.code).toBe(1);
    const notInstalledErr = parseJsonStream(notInstalledRes.stderr).error as Record<string, unknown>;
    expect(notInstalledErr.code).toBe('daemon_not_installed');
    expect('httpStatus' in notInstalledErr).toBe(false);

    // D) Supervisor restartDaemon excludes previous endpoint (pid + startedAt) until new instance is healthy
    const raceBox = realpathSync(temporaryDirectory('sidera-m3-restart-race-'));
    const raceDataDir = path.join(raceBox, 'data');
    const raceSvcDir = path.join(raceBox, 'LaunchAgents');
    const raceEnv = { PATH: '/usr/local/bin:/usr/bin', HOME: raceBox };
    let raceLoaded = true;
    let shouldSwapEndpoint = true;
    const raceRunner: DaemonCommandRunner = async (cmd, args) => {
      if (cmd !== 'launchctl') return { code: 1, stdout: '', stderr: '' };
      if (args[0] === 'print') {
        return raceLoaded
          ? { code: 0, stdout: 'state = running\npid = 41001\n', stderr: '' }
          : { code: 113, stdout: '', stderr: 'Could not find service' };
      }
      if (args[0] === 'kickstart' && shouldSwapEndpoint) {
        setTimeout(() => {
          writeRuntimeEndpointArtifacts({
            dataDir: raceDataDir,
            pid: 41002,
            host: '127.0.0.1',
            port: 4592,
            baseUrl: 'http://127.0.0.1:4592',
            localCliToken: 'new-instance-cli-token',
            startedAt: '2026-12-13T00:00:02.000Z',
            serverEntrypoint: serverDistMain
          });
        }, 120);
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await installDaemon(
      { dataDir: raceDataDir, homeDir: raceBox, env: raceEnv, platform: 'darwin', uid: 501, commandRunner: raceRunner },
      { serviceDir: raceSvcDir, host: '127.0.0.1', port: 4591, start: false }
    );
    writeRuntimeEndpointArtifacts({
      dataDir: raceDataDir,
      pid: 41001,
      host: '127.0.0.1',
      port: 4591,
      baseUrl: 'http://127.0.0.1:4591',
      localCliToken: 'old-instance-cli-token',
      startedAt: '2026-12-13T00:00:00.000Z',
      serverEntrypoint: serverDistMain
    });
    const raceRestart = await restartDaemon(
      {
        dataDir: raceDataDir,
        homeDir: raceBox,
        env: raceEnv,
        platform: 'darwin',
        uid: 501,
        commandRunner: raceRunner,
        waitForSupervisorHealth: true,
        fetch: healthyFetch
      },
      { serviceDir: raceSvcDir, mode: 'supervisor', timeoutSec: 3 }
    );
    expect(raceRestart).toMatchObject({
      restarted: true,
      mode: 'supervisor',
      pid: 41002,
      startedAt: '2026-12-13T00:00:02.000Z'
    });

    // If endpoint stays stuck on previous pid+startedAt despite 200 /api/health, restart times out rather than false-passing
    shouldSwapEndpoint = false;
    await expect(
      restartDaemon(
        {
          dataDir: raceDataDir,
          homeDir: raceBox,
          env: raceEnv,
          platform: 'darwin',
          uid: 501,
          commandRunner: raceRunner,
          waitForSupervisorHealth: true,
          fetch: healthyFetch
        },
        { serviceDir: raceSvcDir, mode: 'supervisor', timeoutSec: 0.25 }
      )
    ).rejects.toMatchObject({ code: 'daemon_start_failed' });
  });

  it('runs full detached daemon lifecycle (start -> status -> logs -> restart -> stop), guards against foreign PID recycling, caps tail reads, and surfaces startup failures fast', async () => {
    const sandbox = realpathSync(temporaryDirectory('sidera-m3-detached-'));
    const dataDir = path.join(sandbox, 'data dir');
    const svcDir = path.join(sandbox, 'empty-services');
    const ownerEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: sandbox,
      HTTP_PROXY: 'http://user:pw-hidden@127.0.0.1:7897'
    };

    // 1) Initial stopped status and empty logs work cleanly
    const initialStatus = await execCli(
      ['daemon', 'status', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(initialStatus.code).toBe(0);
    expect(parseJsonStream(initialStatus.stdout)).toMatchObject({
      ok: true,
      data: { running: false, mode: 'stopped', pid: null, installed: false }
    });

    const emptyLogs = await execCli(
      ['daemon', 'logs', '--data-dir', dataDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(emptyLogs.code).toBe(0);
    expect(parseJsonStream(emptyLogs.stdout)).toMatchObject({
      ok: true,
      data: { stdoutExists: false, stderrExists: false, entries: [] }
    });

    // 2) Real detached start on ephemeral port 0 (exercises public default 30s timeout)
    const startedRes = await execCli(
      [
        'daemon',
        'start',
        '--data-dir',
        dataDir,
        '--service-dir',
        svcDir,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--mode',
        'detached',
        '--json'
      ],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(startedRes.code, startedRes.stderr).toBe(0);
    const startData = parseJsonStream(startedRes.stdout).data as {
      running: boolean;
      started: boolean;
      alreadyRunning: boolean;
      mode: string;
      pid: number;
      url: string;
      port: number;
      stdoutLogPath: string;
      stderrLogPath: string;
    };
    trackPid(startData.pid);
    expect(startData.running).toBe(true);
    expect(startData.started).toBe(true);
    expect(startData.mode).toBe('detached');
    expect(startData.pid).toBeGreaterThan(1);
    expect(startData.port).toBeGreaterThan(0);
    expect(startData.port).not.toBe(4519);
    expect(statSync(path.join(dataDir, 'daemon.pid')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(dataDir, 'logs')).mode & 0o777).toBe(0o700);
    expect(statSync(startData.stdoutLogPath).mode & 0o777).toBe(0o600);
    expect(statSync(startData.stderrLogPath).mode & 0o777).toBe(0o600);

    const healthResp = await fetch(`${startData.url}/api/health`);
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as { service: string; status: string };
    expect(healthJson.service).toBe('sidera');

    // Idempotent second start returns alreadyRunning without double-launching
    const secondStartRes = await execCli(
      ['daemon', 'start', '--data-dir', dataDir, '--service-dir', svcDir, '--port', '0', '--mode', 'detached', '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(secondStartRes.code).toBe(0);
    expect(parseJsonStream(secondStartRes.stdout).data).toMatchObject({
      running: true,
      started: false,
      alreadyRunning: true,
      pid: startData.pid,
      url: startData.url
    });

    // 3) Status & redacted logs including real endpoint token redaction and >512 KiB tail bounding
    const endpointMeta = readRuntimeEndpoint(dataDir);
    expect(endpointMeta).toBeDefined();
    const statusLive = await execCli(
      ['daemon', 'status', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: { ...ownerEnv, SIDERA_CALLER_TOKEN: 'secret-caller-99' }, homeDir: sandbox }
    );
    expect(statusLive.code).toBe(0);
    expect(statusLive.stdout).not.toContain(endpointMeta!.localCliToken);
    expect(statusLive.stdout).not.toContain('secret-caller-99');
    expect(parseJsonStream(statusLive.stdout).data).toMatchObject({
      running: true,
      healthOk: true,
      mode: 'detached',
      pid: startData.pid,
      url: startData.url
    });

    const bigPadding = 'x'.repeat(240) + '\n';
    let paddingChunk = 'early-sentinel-should-be-beyond-512kib\n';
    while (Buffer.byteLength(paddingChunk, 'utf8') < 600 * 1024) {
      paddingChunk += bigPadding;
    }
    appendFileSync(
      startData.stdoutLogPath,
      paddingChunk +
        [
          `token-leak=${endpointMeta!.localCliToken}`,
          'auth=Bearer top-secret-bearer-token-value',
          'proxy=http://charlie:proxy-secret-9@127.0.0.1:7897',
          'tail-line-penultimate',
          'tail-line-final'
        ].join('\n') +
        '\n',
      'utf8'
    );

    const logsRes = await execCli(
      ['daemon', 'logs', '--data-dir', dataDir, '--lines', '5', '--stream', 'stdout', '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(logsRes.code).toBe(0);
    const logsData = parseJsonStream(logsRes.stdout).data as {
      stdoutLines: string[];
      entries: Array<{ stream: string; text: string }>;
    };
    expect(logsData.stdoutLines).toHaveLength(5);
    expect(logsData.stdoutLines[3]).toBe('tail-line-penultimate');
    expect(logsData.stdoutLines[4]).toBe('tail-line-final');
    expect(logsRes.stdout).not.toContain(endpointMeta!.localCliToken);
    expect(logsRes.stdout).not.toContain('top-secret-bearer-token-value');
    expect(logsRes.stdout).not.toContain('proxy-secret-9');
    expect(logsRes.stdout).not.toContain('early-sentinel-should-be-beyond-512kib');

    // 4) Detached restart cleanly replaces old PID with new PID (exercises public default 30s timeout)
    const restartRes = await execCli(
      [
        'daemon',
        'restart',
        '--data-dir',
        dataDir,
        '--service-dir',
        svcDir,
        '--port',
        '0',
        '--mode',
        'detached',
        '--json'
      ],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(restartRes.code, restartRes.stderr).toBe(0);
    const restartData = parseJsonStream(restartRes.stdout).data as {
      restarted: boolean;
      mode: string;
      pid: number;
      url: string;
      port: number;
    };
    trackPid(restartData.pid);
    expect(restartData.restarted).toBe(true);
    expect(restartData.mode).toBe('detached');
    expect(restartData.pid).not.toBe(startData.pid);
    expect(restartData.port).not.toBe(4519);
    expect(isPidAlive(startData.pid)).toBe(false);
    expect(isPidAlive(restartData.pid)).toBe(true);

    // 5) Stale daemon.pid (dead or foreign live PID) MUST NOT shadow live runtime-endpoint.json on status/start/stop
    writeFileSync(path.join(dataDir, 'daemon.pid'), '999999\n', { mode: 0o600 });
    const statusWithStalePid = await execCli(
      ['daemon', 'status', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(statusWithStalePid.code).toBe(0);
    expect(parseJsonStream(statusWithStalePid.stdout).data).toMatchObject({
      running: true,
      healthOk: true,
      mode: 'detached',
      pid: restartData.pid,
      url: restartData.url
    });
    // status is read-only and leaves daemon.pid untouched
    expect(existsSync(path.join(dataDir, 'daemon.pid'))).toBe(true);

    const startWithStalePid = await execCli(
      ['daemon', 'start', '--data-dir', dataDir, '--service-dir', svcDir, '--port', '0', '--mode', 'detached', '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(startWithStalePid.code, startWithStalePid.stderr).toBe(0);
    expect(parseJsonStream(startWithStalePid.stdout).data).toMatchObject({
      running: true,
      started: false,
      alreadyRunning: true,
      pid: restartData.pid,
      url: restartData.url
    });
    expect(existsSync(path.join(dataDir, 'daemon.pid'))).toBe(false);

    // Foreign live PID in daemon.pid while real SIDERA daemon is running: stop cleans stale pid, spares decoy, stops real daemon
    const foreignShadowDecoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    });
    trackPid(foreignShadowDecoy.pid);
    expect(foreignShadowDecoy.pid).toBeDefined();
    writeFileSync(path.join(dataDir, 'daemon.pid'), `${foreignShadowDecoy.pid}\n`, { mode: 0o600 });

    const stopRes = await execCli(
      ['daemon', 'stop', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(stopRes.code, stopRes.stderr).toBe(0);
    expect(parseJsonStream(stopRes.stdout).data).toMatchObject({
      stopped: true,
      alreadyStopped: false,
      stalePidCleaned: true,
      foreignPidIgnored: foreignShadowDecoy.pid,
      pid: restartData.pid
    });
    expect(isPidAlive(restartData.pid)).toBe(false);
    expect(isPidAlive(foreignShadowDecoy.pid!)).toBe(true);
    expect(existsSync(path.join(dataDir, 'daemon.pid'))).toBe(false);
    expect(existsSync(path.join(dataDir, 'runtime-endpoint.json'))).toBe(false);
    try {
      process.kill(foreignShadowDecoy.pid!, 'SIGKILL');
    } catch {
      // Ignore cleanup.
    }

    // 6) Anti-PID-recycling guard: stale daemon.pid pointing to an unrelated live OS process is NEVER killed
    const decoyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    });
    trackPid(decoyChild.pid);
    expect(decoyChild.pid).toBeDefined();
    writeFileSync(path.join(dataDir, 'daemon.pid'), `${decoyChild.pid}\n`, { mode: 0o600 });

    const safeStopRes = await execCli(
      ['daemon', 'stop', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(safeStopRes.code).toBe(0);
    expect(parseJsonStream(safeStopRes.stdout).data).toMatchObject({
      stopped: true,
      alreadyStopped: true,
      stalePidCleaned: true,
      foreignPidIgnored: decoyChild.pid
    });
    expect(existsSync(path.join(dataDir, 'daemon.pid'))).toBe(false);
    expect(isPidAlive(decoyChild.pid!)).toBe(true);
    try {
      process.kill(decoyChild.pid!, 'SIGKILL');
    } catch {
      // Ignore cleanup.
    }

    // Non-numeric JSON in daemon.pid is ignored (no unreachable JSON fallback) and cleaned safely
    writeFileSync(path.join(dataDir, 'daemon.pid'), `{"pid":${process.pid}}\n`, { mode: 0o600 });
    const cleanInvalidPidRes = await execCli(
      ['daemon', 'stop', '--data-dir', dataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(cleanInvalidPidRes.code).toBe(0);
    expect(parseJsonStream(cleanInvalidPidRes.stdout).data).toMatchObject({
      stopped: true,
      alreadyStopped: true,
      stalePidCleaned: true,
      foreignPidIgnored: null
    });
    expect(existsSync(path.join(dataDir, 'daemon.pid'))).toBe(false);

    // 7) Premature exit diagnostics fail fast with stderr tail
    const crashScript = path.join(sandbox, 'crash-entry.mjs');
    writeFileSync(
      crashScript,
      "process.stderr.write('fatal-boot-boom\\n'); process.exit(1);\n",
      'utf8'
    );
    const t0 = Date.now();
    await expect(
      startDaemon(
        {
          dataDir: path.join(sandbox, 'crash-data'),
          homeDir: sandbox,
          env: ownerEnv,
          serverEntrypoint: crashScript
        },
        { mode: 'detached', host: '127.0.0.1', port: 0 }
      )
    ).rejects.toMatchObject({
      code: 'daemon_start_failed',
      message: expect.stringContaining('fatal-boot-boom')
    });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(existsSync(path.join(sandbox, 'crash-data', 'daemon.pid'))).toBe(false);

    // 8) SIGTERM timeout surfaces explicit daemon_stop_timeout (via verified mock ps identity)
    const stubbornChild = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    trackPid(stubbornChild.pid);
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      const timer = setTimeout(() => rejectReady(new Error('stubbornChild did not emit READY')), 5000);
      stubbornChild.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('READY')) {
          clearTimeout(timer);
          resolveReady();
        }
      });
    });
    const stubbornDataDir = path.join(sandbox, 'stubborn-data');
    mkdirSync(stubbornDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(stubbornDataDir, 'daemon.pid'), `${stubbornChild.pid}\n`, { mode: 0o600 });
    await expect(
      stopDaemon(
        {
          dataDir: stubbornDataDir,
          homeDir: sandbox,
          env: ownerEnv,
          commandRunner: async (cmd) => {
            if (cmd === 'ps') {
              return { code: 0, stdout: `${process.execPath} ${serverDistMain} serve\n`, stderr: '' };
            }
            return { code: 1, stdout: '', stderr: '' };
          }
        },
        { serviceDir: svcDir, timeoutSec: 0.25 }
      )
    ).rejects.toMatchObject({ code: 'daemon_stop_timeout' });
    expect(lstatSync(path.join(stubbornDataDir, 'daemon.pid')).isFile()).toBe(true);
    try {
      process.kill(stubbornChild.pid!, 'SIGKILL');
    } catch {
      // Ignore cleanup.
    }
  }, 45_000);

  it('CLI-M3-QA-01: defaults to 30s timeout so >10s graceful drain completes on default restart/stop while explicit --timeout 1 still fails with daemon_stop_timeout', async () => {
    const sandbox = realpathSync(temporaryDirectory('sidera-m3-slow-drain-'));
    const svcDir = path.join(sandbox, 'empty-services');
    const ownerEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: sandbox
    };

    const waitForReadyStdout = async (child: ReturnType<typeof spawn>, label: string): Promise<void> => {
      await new Promise<void>((resolveReady, rejectReady) => {
        let buf = '';
        const timer = setTimeout(() => rejectReady(new Error(`${label} did not emit READY`)), 5000);
        child.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('READY')) {
            clearTimeout(timer);
            resolveReady();
          }
        });
      });
    };

    // 1) Explicit small --timeout 1 still fails cleanly with daemon_stop_timeout (exit 1, no httpStatus)
    const explicitTimeoutChild = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    trackPid(explicitTimeoutChild.pid);
    await waitForReadyStdout(explicitTimeoutChild, 'explicitTimeoutChild');
    const shortDataDir = path.join(sandbox, 'short-timeout-data');
    mkdirSync(shortDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(shortDataDir, 'daemon.pid'), `${explicitTimeoutChild.pid}\n`, { mode: 0o600 });

    const shortStopRes = await execCli(
      ['daemon', 'stop', '--data-dir', shortDataDir, '--service-dir', svcDir, '--timeout', '1', '--json'],
      {
        env: ownerEnv,
        homeDir: sandbox,
        daemonCommandRunner: async (cmd) => {
          if (cmd === 'ps') {
            return { code: 0, stdout: `${process.execPath} ${serverDistMain} serve\n`, stderr: '' };
          }
          return { code: 1, stdout: '', stderr: '' };
        }
      }
    );
    expect(shortStopRes.code).toBe(1);
    const shortErr = parseJsonStream(shortStopRes.stderr).error as Record<string, unknown>;
    expect(shortErr.code).toBe('daemon_stop_timeout');
    expect('httpStatus' in shortErr).toBe(false);
    try {
      process.kill(explicitTimeoutChild.pid!, 'SIGKILL');
    } catch {
      // Ignore cleanup.
    }

    // 2) Slow-draining process taking >10s (10.6s) after SIGTERM succeeds under default 30s timeout on restartDaemon
    const slowDrainChild = spawn(
      process.execPath,
      [
        '-e',
        "let draining = false; process.on('SIGTERM', () => { if (draining) return; draining = true; setTimeout(() => process.exit(0), 10600); }); console.log('READY'); setInterval(() => {}, 1000);"
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    trackPid(slowDrainChild.pid);
    await waitForReadyStdout(slowDrainChild, 'slowDrainChild');
    const slowDataDir = path.join(sandbox, 'slow-drain-data');
    mkdirSync(slowDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(slowDataDir, 'daemon.pid'), `${slowDrainChild.pid}\n`, { mode: 0o600 });

    const restartStartMs = Date.now();
    const restarted = await restartDaemon(
      {
        dataDir: slowDataDir,
        homeDir: sandbox,
        env: ownerEnv,
        commandRunner: async (cmd, args) => {
          if (cmd === 'ps' && args.includes(String(slowDrainChild.pid))) {
            return { code: 0, stdout: `${process.execPath} ${serverDistMain} serve\n`, stderr: '' };
          }
          return { code: 1, stdout: '', stderr: '' };
        }
      },
      {
        serviceDir: svcDir,
        host: '127.0.0.1',
        port: 0,
        mode: 'detached'
      }
    );
    const restartElapsedMs = Date.now() - restartStartMs;
    trackPid(restarted.pid);
    expect(restartElapsedMs).toBeGreaterThanOrEqual(10_200);
    expect(restarted.restarted).toBe(true);
    expect(restarted.mode).toBe('detached');
    expect(restarted.pid).not.toBeNull();
    expect(restarted.pid).not.toBe(slowDrainChild.pid);
    expect(isPidAlive(slowDrainChild.pid!)).toBe(false);
    expect(isPidAlive(restarted.pid!)).toBe(true);
    const healthResp = await fetch(`${restarted.url}/api/health`);
    expect(healthResp.status).toBe(200);

    // Cleanly stop the restarted real daemon using default 30s timeout (no --timeout flag)
    const finalStopRes = await execCli(
      ['daemon', 'stop', '--data-dir', slowDataDir, '--service-dir', svcDir, '--json'],
      { env: ownerEnv, homeDir: sandbox }
    );
    expect(finalStopRes.code, finalStopRes.stderr).toBe(0);
    expect(parseJsonStream(finalStopRes.stdout).data).toMatchObject({
      stopped: true,
      alreadyStopped: false,
      pid: restarted.pid
    });
    expect(isPidAlive(restarted.pid!)).toBe(false);
  }, 45_000);
});

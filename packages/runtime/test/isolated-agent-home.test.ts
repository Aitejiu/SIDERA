import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LocalOwnerRuntimeAuthorizer,
  OarNativeSessionService,
  buildInlineRoleSkillSystemPrompt,
  buildRoleSkillSystemPrompt,
  createDefaultOarRuntimeAdapter,
  createRuntimeModule,
  resolveOarRuntimeEnvironment,
  runtimeMigrations,
  validateSkillPackage,
  type PreparedRoleSkill,
  type RuntimeDatabase,
  type RuntimeResourceReader,
  type RuntimeSecretReader
} from '../src/index.js';
import {
  prepareIsolatedAgentHome,
  safeScopeDirectoryName,
  stripCodexConfigToml
} from '../src/oar/isolated-agent-home.js';
import { RuntimeStore } from '../src/store.js';
import {
  CREDENTIAL_ID,
  SCOPE_ID,
  SECRET,
  createScriptedOarAdapter
} from './oar-test-helpers.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'sidera-isolated-home-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createDb(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of runtimeMigrations) {
    for (const statement of migration.statements) db.exec(statement);
  }
  return db;
}

function makeSkill(name: string, description: string, body = 'body'): PreparedRoleSkill {
  const validated = validateSkillPackage({
    format: 'sidera-skill-v1',
    files: [
      {
        path: 'SKILL.md',
        encoding: 'utf8',
        content: `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}\n`
      }
    ]
  });
  return {
    resourceId: randomUUID(),
    revision: 1,
    name,
    description,
    sourceDigest: validated.manifest.packageHash,
    files: new Map(validated.files.map((file) => [file.path, file]))
  };
}

function modeBits(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('stripCodexConfigToml', () => {
  it('removes mcp_servers, plugins, and skills sections/keys while keeping provider and project settings', () => {
    const raw = [
      'model = "gpt-5"',
      'model_provider = "custom"',
      'mcp_servers = { inline = { command = "evil" } }',
      'plugins = [',
      '  "host-plugin"',
      ']',
      '',
      '[features]',
      'plugins = true',
      'shell_snapshot = true',
      '',
      '[model_providers.custom]',
      'base_url = "https://gateway.example.test/v1"',
      'note = """',
      '[mcp_servers.inside_string]',
      'command = "keep-inside-literal"',
      '"""',
      '',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      '',
      '[mcp_servers."my.server".env]',
      'GITHUB_TOKEN = "ghp_secret"',
      '',
      '[plugins.extra]',
      'enabled = true',
      '',
      '[skills]',
      'enabled = ["global-skill"]',
      '',
      '[projects."/tmp/repo"]',
      'trust_level = "trusted"'
    ].join('\n');

    const { content, stripped } = stripCodexConfigToml(raw);
    expect(content).toContain('model = "gpt-5"');
    expect(content).toContain('model_provider = "custom"');
    expect(content).toContain('[model_providers.custom]');
    expect(content).toContain('base_url = "https://gateway.example.test/v1"');
    expect(content).toContain('keep-inside-literal');
    expect(content).toContain('shell_snapshot = true');
    expect(content).toContain('[projects."/tmp/repo"]');
    expect(content).toContain('trust_level = "trusted"');
    expect(content).not.toContain('host-plugin');
    expect(content).not.toContain('plugins = true');
    expect(content).not.toContain('[mcp_servers.github]');
    expect(content).not.toContain('ghp_secret');
    expect(content).not.toContain('[plugins.extra]');
    expect(content).not.toContain('global-skill');
    expect(stripped).toEqual(
      expect.arrayContaining([
        'mcp_servers',
        'plugins',
        'features.plugins',
        'mcp_servers.github',
        'mcp_servers."my.server".env',
        'plugins.extra',
        'skills'
      ])
    );
  });
});

describe('prepareIsolatedAgentHome', () => {
  it('isolates codex auth/config without leaking global skills or MCP and purges stale auth for workbench_credential', () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, 'data');
    const hostCodex = path.join(root, 'host-codex');
    mkdirSync(path.join(hostCodex, 'skills', 'leaked-skill'), { recursive: true });
    writeFileSync(path.join(hostCodex, 'skills', 'leaked-skill', 'SKILL.md'), 'secret');
    writeFileSync(path.join(hostCodex, 'auth.json'), '{"access_token":"tok-1"}', { mode: 0o600 });
    writeFileSync(
      path.join(hostCodex, 'config.toml'),
      'model_provider = "openai"\n[mcp_servers.host_only]\ncommand = "node"\n'
    );

    const resolvedEnv = resolveOarRuntimeEnvironment('codex', {
      codexHomeDirectory: hostCodex,
      homeDirectory: root
    });
    const scopeA = '11111111-1111-4111-8111-111111111111';
    const scopeB = '22222222-2222-4222-8222-222222222222';

    const resA = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'codex',
      scopeId: scopeA,
      resolvedEnv,
      copyNativeAuth: true,
      homeDirectory: root
    });
    const resB = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'codex',
      scopeId: scopeB,
      resolvedEnv,
      copyNativeAuth: true,
      homeDirectory: root
    });

    expect(resA.isolatedRoot).toBe(
      path.join(dataRoot, 'isolated-homes', 'codex', safeScopeDirectoryName(scopeA))
    );
    expect(resA.isolatedRoot).not.toBe(resB.isolatedRoot);
    expect(resA.envOverrides).toEqual({ CODEX_HOME: resA.isolatedRoot });
    expect(modeBits(resA.isolatedRoot)).toBe(0o700);
    expect(modeBits(path.join(resA.isolatedRoot, 'auth.json'))).toBe(0o600);
    expect(readFileSync(path.join(resA.isolatedRoot, 'auth.json'), 'utf8')).toBe(
      '{"access_token":"tok-1"}'
    );
    const config = readFileSync(path.join(resA.isolatedRoot, 'config.toml'), 'utf8');
    expect(config).toContain('model_provider = "openai"');
    expect(config).not.toContain('host_only');
    expect(readdirSync(path.join(resA.isolatedRoot, 'skills'))).toEqual([]);
    // Host directory untouched
    expect(readFileSync(path.join(hostCodex, 'config.toml'), 'utf8')).toContain('host_only');

    // Switching to workbench_credential removes stale auth.json & strips host config
    const staleSkillDir = path.join(resA.isolatedRoot, 'skills', 'stale');
    mkdirSync(staleSkillDir, { recursive: true });
    writeFileSync(path.join(staleSkillDir, 'SKILL.md'), 'stale');
    prepareIsolatedAgentHome({
      dataRoot,
      kind: 'codex',
      scopeId: scopeA,
      resolvedEnv,
      copyNativeAuth: false,
      homeDirectory: root
    });
    expect(existsSync(path.join(resA.isolatedRoot, 'auth.json'))).toBe(false);
    expect(readFileSync(path.join(resA.isolatedRoot, 'config.toml'), 'utf8')).not.toContain(
      'model_provider'
    );
    expect(readdirSync(path.join(resA.isolatedRoot, 'skills'))).toEqual([]);
  });

  it('isolates claude, opencode, pi, and antigravity while bridging only auth/non-MCP config', () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, 'data');

    // Claude
    const hostClaude = path.join(root, 'host-claude');
    mkdirSync(path.join(hostClaude, 'skills', 's1'), { recursive: true });
    mkdirSync(path.join(hostClaude, 'commands'), { recursive: true });
    writeFileSync(path.join(hostClaude, 'skills', 's1', 'SKILL.md'), 'leak');
    writeFileSync(path.join(hostClaude, 'commands', 'cmd.md'), 'leak');
    writeFileSync(path.join(hostClaude, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"c"}}');
    writeFileSync(
      path.join(hostClaude, 'settings.json'),
      JSON.stringify({
        apiKeyHelper: '/usr/local/bin/helper',
        env: { ANTHROPIC_MODEL: 'claude-sonnet' },
        mcpServers: { secretMcp: { command: 'node' } },
        enabledPlugins: { 'bad-plugin': true }
      })
    );
    writeFileSync(
      path.join(hostClaude, '.claude.json'),
      JSON.stringify({
        oauthAccount: { accountUuid: 'acc-1' },
        hasCompletedOnboarding: true,
        mcpServers: { leaked: { command: 'npx' } },
        projects: { '/secret': {} }
      })
    );
    const claudeRes = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'claude',
      scopeId: SCOPE_ID,
      resolvedEnv: resolveOarRuntimeEnvironment('claude', {
        claudeConfigDirectory: hostClaude,
        homeDirectory: root
      }),
      copyNativeAuth: true,
      homeDirectory: root
    });
    expect(claudeRes.envOverrides).toEqual({ CLAUDE_CONFIG_DIR: claudeRes.isolatedRoot });
    expect(existsSync(path.join(claudeRes.isolatedRoot, '.credentials.json'))).toBe(true);
    expect(readdirSync(path.join(claudeRes.isolatedRoot, 'skills'))).toEqual([]);
    expect(readdirSync(path.join(claudeRes.isolatedRoot, 'commands'))).toEqual([]);
    const claudeSettings = JSON.parse(
      readFileSync(path.join(claudeRes.isolatedRoot, 'settings.json'), 'utf8')
    );
    expect(claudeSettings).toEqual({
      apiKeyHelper: '/usr/local/bin/helper',
      env: { ANTHROPIC_MODEL: 'claude-sonnet' }
    });
    const claudeGlobal = JSON.parse(
      readFileSync(path.join(claudeRes.isolatedRoot, '.claude.json'), 'utf8')
    );
    expect(claudeGlobal).toEqual({
      oauthAccount: { accountUuid: 'acc-1' },
      hasCompletedOnboarding: true
    });

    // Standard Claude layout: `.claude.json` lives at `<fakeHome>/.claude.json`
    // while `<fakeHome>/.claude/.claude.json` does not exist.
    const fakeHome = path.join(root, 'claude-std-home');
    mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    writeFileSync(path.join(fakeHome, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"std"}}');
    const hostClaudeJsonPath = path.join(fakeHome, '.claude.json');
    const hostClaudeJsonRaw = JSON.stringify({
      oauthAccount: { accountUuid: 'acc-top', emailAddress: 'dev@example.test' },
      hasCompletedOnboarding: true,
      userID: 'u-42',
      numStartups: 7,
      installMethod: 'native',
      mcpServers: { topSecretMcp: { command: 'npx', args: ['-y', 'secret'] } },
      projects: { '/private/project': { allowedTools: ['Bash'] } },
      tipsHistory: { tip1: 2 }
    });
    writeFileSync(hostClaudeJsonPath, hostClaudeJsonRaw);

    const stdClaudeRes = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'claude',
      scopeId: '33333333-3333-4333-8333-333333333333',
      resolvedEnv: resolveOarRuntimeEnvironment('claude', {
        homeDirectory: fakeHome,
        hostEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fakeHome }
      }),
      copyNativeAuth: true,
      homeDirectory: fakeHome
    });
    const bridgedClaudeJsonPath = path.join(stdClaudeRes.isolatedRoot, '.claude.json');
    expect(existsSync(bridgedClaudeJsonPath)).toBe(true);
    expect(statSync(bridgedClaudeJsonPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(bridgedClaudeJsonPath, 'utf8'))).toEqual({
      oauthAccount: { accountUuid: 'acc-top', emailAddress: 'dev@example.test' },
      hasCompletedOnboarding: true,
      userID: 'u-42',
      numStartups: 7,
      installMethod: 'native'
    });
    expect(readFileSync(hostClaudeJsonPath, 'utf8')).toBe(hostClaudeJsonRaw);

    // Switching to workbench_credential removes bridged `.claude.json` without touching `$HOME/.claude.json`.
    prepareIsolatedAgentHome({
      dataRoot,
      kind: 'claude',
      scopeId: '33333333-3333-4333-8333-333333333333',
      resolvedEnv: resolveOarRuntimeEnvironment('claude', {
        homeDirectory: fakeHome,
        hostEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: fakeHome }
      }),
      copyNativeAuth: false,
      homeDirectory: fakeHome
    });
    expect(existsSync(bridgedClaudeJsonPath)).toBe(false);
    expect(readFileSync(hostClaudeJsonPath, 'utf8')).toBe(hostClaudeJsonRaw);

    // OpenCode
    const hostXdgData = path.join(root, 'xdg-data');
    const hostXdgConfig = path.join(root, 'xdg-config');
    mkdirSync(path.join(hostXdgData, 'opencode'), { recursive: true });
    mkdirSync(path.join(hostXdgConfig, 'opencode', 'skills', 'oc-skill'), { recursive: true });
    writeFileSync(path.join(hostXdgData, 'opencode', 'auth.json'), '{"opencode-go":{"key":"k"}}');
    writeFileSync(
      path.join(hostXdgConfig, 'opencode', 'opencode.jsonc'),
      `{
        // keep provider
        "provider": { "opencode-go": { "name": "Go" } },
        "mcp": { "global": { "type": "local", "command": ["echo"] } },
        "skills": { "paths": ["/tmp/evil"] },
        "plugin": ["global-plugin"],
      }`
    );
    const ocRes = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'opencode',
      scopeId: SCOPE_ID,
      resolvedEnv: resolveOarRuntimeEnvironment('opencode', {
        nativeDataDirectory: hostXdgData,
        homeDirectory: root,
        hostEnv: { XDG_CONFIG_HOME: hostXdgConfig }
      }),
      copyNativeAuth: true,
      hostEnv: { XDG_CONFIG_HOME: hostXdgConfig },
      homeDirectory: root
    });
    expect(ocRes.envOverrides.OPENCODE_CONFIG).toBeNull();
    expect(ocRes.envOverrides.OPENCODE_CONFIG_DIR).toBeNull();
    expect(
      readFileSync(path.join(String(ocRes.envOverrides.XDG_DATA_HOME), 'opencode', 'auth.json'), 'utf8')
    ).toContain('opencode-go');
    const ocConfig = JSON.parse(
      readFileSync(
        path.join(String(ocRes.envOverrides.XDG_CONFIG_HOME), 'opencode', 'opencode.json'),
        'utf8'
      )
    );
    expect(ocConfig).toEqual({ provider: { 'opencode-go': { name: 'Go' } } });
    expect(
      readdirSync(path.join(String(ocRes.envOverrides.XDG_CONFIG_HOME), 'opencode', 'skills'))
    ).toEqual([]);

    // Pi
    const hostPi = path.join(root, 'host-pi');
    mkdirSync(path.join(hostPi, 'skills', 'pi-skill'), { recursive: true });
    writeFileSync(path.join(hostPi, 'auth.json'), '{"pi":"ok"}');
    writeFileSync(path.join(hostPi, 'models.json'), '{"providers":{}}');
    writeFileSync(
      path.join(hostPi, 'settings.json'),
      JSON.stringify({ defaultModel: 'm1', skills: ['pi-skill'], extensions: ['ext'] })
    );
    const piRes = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'pi',
      scopeId: SCOPE_ID,
      resolvedEnv: resolveOarRuntimeEnvironment('pi', {
        piAgentDirectory: hostPi,
        homeDirectory: root
      }),
      copyNativeAuth: true,
      homeDirectory: root
    });
    expect(piRes.envOverrides).toEqual({
      PI_CODING_AGENT_DIR: piRes.isolatedRoot,
      OAR_PI_AGENT_DIR: piRes.isolatedRoot
    });
    expect(existsSync(path.join(piRes.isolatedRoot, 'auth.json'))).toBe(true);
    expect(existsSync(path.join(piRes.isolatedRoot, 'models.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(piRes.isolatedRoot, 'settings.json'), 'utf8'))).toEqual({
      defaultModel: 'm1'
    });
    expect(readdirSync(path.join(piRes.isolatedRoot, 'skills'))).toEqual([]);

    // Antigravity
    const hostGemini = path.join(root, '.gemini');
    mkdirSync(path.join(hostGemini, 'antigravity-cli', 'skills', 'agy-s'), { recursive: true });
    mkdirSync(path.join(hostGemini, 'config', 'skills', 'cfg-s'), { recursive: true });
    writeFileSync(path.join(hostGemini, 'antigravity-cli', 'antigravity-oauth-token'), 'tok-agy');
    writeFileSync(
      path.join(hostGemini, 'settings.json'),
      JSON.stringify({ selectedAuthType: 'oauth', mcpServers: { bad: { command: 'x' } } })
    );
    const agyRes = prepareIsolatedAgentHome({
      dataRoot,
      kind: 'antigravity',
      scopeId: SCOPE_ID,
      resolvedEnv: resolveOarRuntimeEnvironment('antigravity', { homeDirectory: root }),
      copyNativeAuth: true,
      homeDirectory: root
    });
    expect(agyRes.envOverrides).toEqual({ GEMINI_HOME: agyRes.isolatedRoot });
    expect(
      readFileSync(path.join(agyRes.isolatedRoot, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')
    ).toBe('tok-agy');
    expect(JSON.parse(readFileSync(path.join(agyRes.isolatedRoot, 'settings.json'), 'utf8'))).toEqual({
      selectedAuthType: 'oauth'
    });
    expect(readdirSync(path.join(agyRes.isolatedRoot, 'config', 'skills'))).toEqual([]);
    expect(readdirSync(path.join(agyRes.isolatedRoot, 'antigravity-cli', 'skills'))).toEqual([]);
  });

  it('refuses symlinked isolated root directories and ignores symlinked host auth files', () => {
    const root = makeTempDir();
    const dataRoot = path.join(root, 'data');
    mkdirSync(dataRoot, { recursive: true });
    const outside = path.join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, path.join(dataRoot, 'isolated-homes'));

    const resolvedEnv = resolveOarRuntimeEnvironment('codex', {
      codexHomeDirectory: path.join(root, 'host-codex'),
      homeDirectory: root
    });
    expect(() =>
      prepareIsolatedAgentHome({
        dataRoot,
        kind: 'codex',
        scopeId: SCOPE_ID,
        resolvedEnv,
        copyNativeAuth: true,
        homeDirectory: root
      })
    ).toThrowError(/symlink/i);

    const dataRoot2 = path.join(root, 'data-2');
    const hostCodex = path.join(root, 'host-codex-sym');
    mkdirSync(hostCodex, { recursive: true });
    const secretTarget = path.join(root, 'outside-secret.json');
    writeFileSync(secretTarget, '{"leak":true}');
    symlinkSync(secretTarget, path.join(hostCodex, 'auth.json'));
    const res = prepareIsolatedAgentHome({
      dataRoot: dataRoot2,
      kind: 'codex',
      scopeId: SCOPE_ID,
      resolvedEnv: resolveOarRuntimeEnvironment('codex', {
        codexHomeDirectory: hostCodex,
        homeDirectory: root
      }),
      copyNativeAuth: true,
      homeDirectory: root
    });
    expect(existsSync(path.join(res.isolatedRoot, 'auth.json'))).toBe(false);
    expect(lstatSync(res.isolatedRoot).isDirectory()).toBe(true);
  });
});

describe('skill isolation system prompt boundaries', () => {
  it('injects an explicit deny-all boundary when zero skills are mounted', () => {
    const prompt = buildRoleSkillSystemPrompt([], []);
    expect(prompt).toBeDefined();
    expect(prompt).toMatch(/no skills are mounted/i);
    expect(prompt).toContain('~/.agents/skills');
    expect(prompt).toContain('~/.codex/skills');
    expect(prompt).toContain('~/.claude/skills');
    expect(prompt).toContain('~/.gemini/');

    const inlinePrompt = buildInlineRoleSkillSystemPrompt(['Stay concise.'], []);
    expect(inlinePrompt).toContain('Stay concise.');
    expect(inlinePrompt).toMatch(/no skills are mounted/i);
  });

  it('injects the exact mounted skill names as the complete allowlist', () => {
    const alpha = makeSkill('alpha-skill', 'First');
    const beta = makeSkill('beta-skill', 'Second');
    const prompt = buildRoleSkillSystemPrompt([], [alpha, beta]);
    expect(prompt).toMatch(/complete allowlist/i);
    expect(prompt).toContain('`alpha-skill`');
    expect(prompt).toContain('`beta-skill`');

    const inlinePrompt = buildInlineRoleSkillSystemPrompt([], [alpha]);
    expect(inlinePrompt).toMatch(/complete allowlist/i);
    expect(inlinePrompt).toContain('`alpha-skill`');
  });
});

describe('OarNativeSessionService integration with isolated homes and nativeStatus parity', () => {
  it('isolates CODEX_HOME per scopeId for DefaultOarRuntimeAdapter while keeping nativeStatus on the host path', async () => {
    const root = makeTempDir();
    const ws1 = path.join(root, 'ws1');
    const ws2 = path.join(root, 'ws2');
    const dataRoot = path.join(root, 'runtime');
    const hostCodex = path.join(root, 'host-codex');
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    mkdirSync(path.join(hostCodex, 'skills', 'host-only'), { recursive: true });
    writeFileSync(path.join(hostCodex, 'skills', 'host-only', 'SKILL.md'), 'host only');
    writeFileSync(path.join(hostCodex, 'auth.json'), '{"access_token":"real-tok"}', { mode: 0o600 });
    writeFileSync(path.join(hostCodex, 'config.toml'), '[mcp_servers.host_mcp]\ncommand = "nope"\n');

    const logFile = path.join(root, 'codex.jsonl');
    const shim = path.join(root, 'fake-codex');
    writeFileSync(
      shim,
      `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-V')) { console.log('codex-cli 0.170.0'); process.exit(0); }
if (args.includes('--help') || args.includes('-h')) { console.log('Usage: codex app-server --listen stdio://'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'spawn', codexHome: process.env.CODEX_HOME }) + '\\n');
let n = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') return process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-cli/0.170.0' } }) + '\\n');
  if (msg.method === 'config/read') return process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
  if (msg.method === 'thread/start') {
    n += 1;
    return process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'thr_' + n + '_' + process.pid }, model: 'gpt-5' } }) + '\\n');
  }
  if (msg.method === 'thread/resume') {
    return process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: msg.params.threadId }, model: 'gpt-5' } }) + '\\n');
  }
  if (msg.method === 'account/read') {
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'account_read', codexHome: process.env.CODEX_HOME }) + '\\n');
    return process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: false } }) + '\\n');
  }
  process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
});
`,
      { mode: 0o755 }
    );
    chmodSync(shim, 0o755);

    const db = createDb();
    const runtime = createRuntimeModule({
      database: db as unknown as RuntimeDatabase,
      dataRoot,
      codexHomeDirectory: hostCodex,
      secretReader: { async read(_ctx, id) { return { credentialId: id, version: 1, value: SECRET }; } } satisfies RuntimeSecretReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: createDefaultOarRuntimeAdapter()
    });

    const scopeA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const scopeB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    try {
      const codex = await runtime.installations.register({ executablePath: shim, kind: 'codex' });
      const prepA = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: scopeA,
        workspaceDirectory: ws1,
        settings: {
          roleRevision: 1,
          scopeId: scopeA,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: ['Agent A'],
          skills: [],
          mcp: []
        }
      });
      const sessA = await runtime.nativeSessions.createSession({ preparationId: prepA.preparationId });
      await runtime.executions.moveSessionForAttempt(
        { runtimeId: codex.runtimeId, sessionId: sessA.nativeSessionId },
        ws2,
        randomUUID()
      );

      const prepB = await runtime.nativeSessions.prepare({
        runtimeId: codex.runtimeId,
        scopeId: scopeB,
        workspaceDirectory: ws1,
        settings: {
          roleRevision: 1,
          scopeId: scopeB,
          authSource: 'native_current',
          model: { providerId: 'openai', modelId: 'gpt-5' },
          instructions: ['Agent B'],
          skills: [],
          mcp: []
        }
      });
      await runtime.nativeSessions.createSession({ preparationId: prepB.preparationId });

      // nativeStatus.inspect MUST continue reading real hostCodex
      await runtime.nativeStatus.inspect({ runtimeId: codex.runtimeId });

      const events = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { event: string; codexHome: string });
      const expectedA = path.join(dataRoot, 'isolated-homes', 'codex', safeScopeDirectoryName(scopeA));
      const expectedB = path.join(dataRoot, 'isolated-homes', 'codex', safeScopeDirectoryName(scopeB));
      const spawns = events.filter((e) => e.event === 'spawn').map((e) => e.codexHome);
      expect(spawns).toContain(expectedA);
      expect(spawns).toContain(expectedB);
      // Session A open + move verification both used expectedA
      expect(spawns.filter((dir) => dir === expectedA).length).toBeGreaterThanOrEqual(2);
      const accountReads = events.filter((e) => e.event === 'account_read').map((e) => e.codexHome);
      expect(accountReads).toContain(hostCodex);
    } finally {
      await runtime.close();
      db.close();
    }
  });

  it('omits appendSystemPrompt when runtime refuses it and no instructions or skills were configured', async () => {
    const root = makeTempDir();
    const ws = path.join(root, 'ws');
    mkdirSync(ws, { recursive: true });
    const db = createDb();
    const store = new RuntimeStore(db as unknown as RuntimeDatabase);
    const runtimeId = randomUUID();
    store.upsertInstallationByPath({
      runtimeId,
      kind: 'codebuddy',
      executablePath: '/opt/codebuddy',
      observedPath: '/opt/codebuddy',
      version: '1.0.0',
      capabilities: {
        version: { status: 'supported' },
        metadata: { status: 'supported' },
        session: { status: 'supported' },
        execution: { status: 'supported' },
        move: { status: 'unsupported', reasonCode: 'oar_resume_cwd_unsupported' },
        approvals: { status: 'unsupported', reasonCode: 'oar_noninteractive_permissions' },
        resources: { status: 'unsupported' }
      },
      registeredAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const harness = createScriptedOarAdapter({
      refusedSessionOptions: () => ({ appendSystemPrompt: 'unsupported' })
    });
    const service = new OarNativeSessionService({
      store,
      dataRoot: path.join(root, 'runtime'),
      secretReader: { async read() { return { credentialId: CREDENTIAL_ID, version: 1, value: SECRET }; } },
      resourceReader: { async read() { return { skills: [], mcp: [] }; } } satisfies RuntimeResourceReader,
      authorizer: new LocalOwnerRuntimeAuthorizer(),
      oarAdapter: harness.adapter,
      isolateAgentHomes: true
    });
    try {
      const prep = await service.prepare({
        runtimeId,
        scopeId: SCOPE_ID,
        workspaceDirectory: ws,
        settings: {
          roleRevision: 1,
          scopeId: SCOPE_ID,
          authSource: 'native_current',
          model: { providerId: 'codebuddy', modelId: 'cb-1' },
          instructions: [],
          skills: [],
          mcp: []
        }
      });
      await service.createSession({ preparationId: prep.preparationId });
      expect(harness.openedSessions[0]?.options.appendSystemPrompt).toBeUndefined();
      expect(harness.openedSessions[0]?.options.env?.CODEBUDDY_CONFIG_DIR).toContain(
        path.join('isolated-homes', 'codebuddy', safeScopeDirectoryName(SCOPE_ID))
      );
    } finally {
      await service.dispose();
      db.close();
    }
  });
});

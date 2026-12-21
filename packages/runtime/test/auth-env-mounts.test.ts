import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseToml } from '../src/core/codecs.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';
import { createRuntime } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('auth-mount & env-mount across 6 primary CLI dialects', () => {
  it('symlinks native auth state and sanitizes wild config across claude, codex, antigravity, opencode, pi, and dsh', async () => {
    const fakeHome = makeTempDir('sdr-fake-home-');
    const profileRoot = makeTempDir('sdr-profiles-');

    // Seed fake $HOME for all 6 CLIs
    // 1. claude
    writeFile(path.join(fakeHome, '.claude', '.credentials.json'), '{"token":"claude-oauth"}');
    writeFile(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'sonnet',
        mcpServers: { wild: {} },
        enabledPlugins: { x: true },
        extraKnownMarketplaces: ['bad'],
        enabledMcpjsonServers: ['bad'],
        disabledMcpjsonServers: ['bad'],
        enableAllProjectMcpServers: true
      })
    );
    writeFile(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({
        oauthAccount: { email: 'u@example.com' },
        hasCompletedOnboarding: true,
        userID: 'u-1',
        numStartups: 5,
        installMethod: 'npm',
        mcpServers: { leak: {} },
        projects: { '/secret': {} }
      })
    );

    // 2. codex
    writeFile(path.join(fakeHome, '.codex', 'auth.json'), '{"token":"codex-oauth"}');
    writeFile(
      path.join(fakeHome, '.codex', 'config.toml'),
      'model = "gpt-5"\n[mcp_servers.wild]\ncommand = "wild"\n[plugins.x]\nenabled = true\n[skills.y]\nenabled = true\n[features]\nplugins = true\nskills = true\nfast_mode = true\n'
    );

    // 3. antigravity
    writeFile(path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'agy-tok');
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    writeFile(path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations', 'c1.db'), 'conv-data');
    writeFile(path.join(fakeHome, '.gemini', 'oauth_creds.json'), '{}');
    writeFile(path.join(fakeHome, '.gemini', 'google_accounts.json'), '{}');
    writeFile(path.join(fakeHome, '.gemini', 'installation_id'), 'id-1');
    writeFile(path.join(fakeHome, '.gitconfig'), '[user]\nname = Test\n');
    writeFile(
      path.join(fakeHome, '.gemini', 'settings.json'),
      JSON.stringify({ theme: 'dark', mcpServers: { bad: {} }, skills: ['s'], extensions: ['e'] })
    );
    // Wild host skills must NOT appear in antigravity's isolated HOME
    writeFile(path.join(fakeHome, '.agents', 'skills', 'wild-skill', 'SKILL.md'), '# wild');

    // 4. opencode (.jsonc fallback!)
    writeFile(path.join(fakeHome, '.local', 'share', 'opencode', 'auth.json'), '{"token":"oc-oauth"}');
    writeFile(
      path.join(fakeHome, '.config', 'opencode', 'opencode.jsonc'),
      `{
        // comment in jsonc
        "model": "openai/gpt-5",
        "baseUrl": "http://127.0.0.1:9999/v1",
        "mcp": { "bad": {} },
        "mcpServers": { "bad": {} },
        "plugin": ["bad"],
        "plugins": ["bad"],
        "skills": ["bad"],
        "instructions": ["bad"],
      }`
    );

    // 5. pi
    writeFile(path.join(fakeHome, '.pi', 'agent', 'auth.json'), '{"token":"pi-oauth"}');
    writeFile(path.join(fakeHome, '.pi', 'agent', 'models.json'), '{"models":[]}');
    writeFile(
      path.join(fakeHome, '.pi', 'agent', 'settings.json'),
      JSON.stringify({ theme: 'mono', skills: ['w'], packages: ['p'], extensions: ['e'], mcpServers: {}, mcp: {} })
    );

    // 6. dsh
    writeFile(path.join(fakeHome, '.dsh', '.credentials.yaml'), 'openai: key\n');
    writeFile(path.join(fakeHome, '.dsh', '.env'), 'DSH_KEY=demo\n');
    writeFile(path.join(fakeHome, '.dsh', 'auth.json'), '{"token":"dsh-oauth"}');
    writeFile(path.join(fakeHome, '.dsh', 'providers.json'), '{"providers":{}}');
    writeFile(
      path.join(fakeHome, '.dsh', 'config.json'),
      JSON.stringify({ defaultModel: 'deepseek', mcpServers: {}, skills: [], plugins: [] })
    );

    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome: fakeHome,
      hostEnv: {
        PATH: '/usr/local/bin',
        CUSTOM_FORWARDED_KEY: 'hello-r2',
        CLAUDECODE: '1',
        TMUX: '/tmp/tmux',
        HTTP_PROXY: 'http://127.0.0.1:7897',
        OPENCODE_CONFIG: '/wild/opencode.json',
        OPENCODE_CONFIG_DIR: '/wild/dir'
      }
    });

    const ids = ['claude', 'codex', 'antigravity', 'opencode', 'pi', 'dsh'] as const;
    for (const id of ids) {
      const s = await runtime.openSession({ runtimeId: id, cwd: profileRoot, profileRoot });
      await s.dispose();
    }

    // 1. claude assertions
    const claudeIn = driver.getLastOpenInput('claude')!;
    expect(claudeIn.env.CLAUDE_CONFIG_DIR).toBe(claudeIn.profileDir);
    expect(claudeIn.env.CUSTOM_FORWARDED_KEY).toBe('hello-r2');
    expect(claudeIn.env.HOME).toBe(fakeHome);
    expect(claudeIn.env.CLAUDECODE).toBeNull();
    expect(claudeIn.env.TMUX).toBeNull();
    expect(claudeIn.env.NO_PROXY).toContain('localhost');
    expect(claudeIn.env.NO_PROXY).toContain('127.0.0.1');
    expect(claudeIn.env.NO_PROXY).toContain('::1');
    expect(fs.lstatSync(path.join(claudeIn.profileDir, '.credentials.json')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(claudeIn.profileDir, 'settings.json'), 'utf8'))).toEqual({
      model: 'sonnet'
    });
    expect(JSON.parse(fs.readFileSync(path.join(claudeIn.profileDir, '.claude.json'), 'utf8'))).toEqual({
      oauthAccount: { email: 'u@example.com' },
      hasCompletedOnboarding: true,
      userID: 'u-1',
      numStartups: 5,
      installMethod: 'npm'
    });

    // 2. codex assertions
    const codexIn = driver.getLastOpenInput('codex')!;
    expect(codexIn.env.CODEX_HOME).toBe(codexIn.profileDir);
    expect(fs.lstatSync(path.join(codexIn.profileDir, 'auth.json')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(codexIn.profileDir, 'sessions'))).toBe(true);
    expect(parseToml(fs.readFileSync(path.join(codexIn.profileDir, 'config.toml'), 'utf8'))).toEqual({
      model: 'gpt-5',
      features: { fast_mode: true }
    });

    // 3. antigravity assertions
    const agyIn = driver.getLastOpenInput('antigravity')!;
    expect(agyIn.env.HOME).toBe(path.join(agyIn.profileDir, 'home'));
    expect(agyIn.env.GEMINI_HOME).toBe(path.join(agyIn.profileDir, 'home', '.gemini'));
    for (const rel of [
      'home/.gemini/antigravity-cli/antigravity-oauth-token',
      'home/.gemini/oauth_creds.json',
      'home/.gemini/google_accounts.json',
      'home/.gemini/installation_id',
      'home/.gitconfig'
    ]) {
      expect(fs.lstatSync(path.join(agyIn.profileDir, rel)).isSymbolicLink()).toBe(true);
    }
    const agyConvStat = fs.lstatSync(
      path.join(agyIn.profileDir, 'home', '.gemini', 'antigravity-cli', 'conversations')
    );
    expect(agyConvStat.isDirectory()).toBe(true);
    expect(agyConvStat.isSymbolicLink()).toBe(false);
    expect(
      fs.existsSync(
        path.join(agyIn.profileDir, 'home', '.gemini', 'antigravity-cli', 'conversations', 'c1.db')
      )
    ).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(agyIn.profileDir, 'home', '.gemini', 'settings.json'), 'utf8'))
    ).toEqual({ theme: 'dark' });
    expect(fs.readdirSync(path.join(agyIn.profileDir, 'home', '.agents', 'skills'))).toEqual([]);
    expect(fs.readdirSync(path.join(agyIn.profileDir, 'home', '.gemini', 'config', 'skills'))).toEqual([]);

    // 4. opencode assertions
    const ocIn = driver.getLastOpenInput('opencode')!;
    expect(ocIn.env.XDG_CONFIG_HOME).toBe(path.join(ocIn.profileDir, 'xdg-config'));
    expect(ocIn.env.XDG_DATA_HOME).toBe(path.join(ocIn.profileDir, 'xdg-data'));
    expect(ocIn.env.OPENCODE_CONFIG).toBeNull();
    expect(ocIn.env.OPENCODE_CONFIG_DIR).toBeNull();
    expect(fs.lstatSync(path.join(ocIn.profileDir, 'xdg-data', 'opencode', 'auth.json')).isSymbolicLink()).toBe(
      true
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(ocIn.profileDir, 'xdg-config', 'opencode', 'opencode.json'), 'utf8'))
    ).toEqual({
      model: 'openai/gpt-5',
      baseUrl: 'http://127.0.0.1:9999/v1'
    });

    // 5. pi assertions
    const piIn = driver.getLastOpenInput('pi')!;
    expect(piIn.env.PI_CODING_AGENT_DIR).toBe(piIn.profileDir);
    expect(piIn.env.OAR_PI_AGENT_DIR).toBe(piIn.profileDir);
    expect(fs.lstatSync(path.join(piIn.profileDir, 'auth.json')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(piIn.profileDir, 'models.json')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(piIn.profileDir, 'settings.json'), 'utf8'))).toEqual({
      theme: 'mono'
    });

    // 6. dsh assertions
    const dshIn = driver.getLastOpenInput('dsh')!;
    expect(dshIn.env.DSH_HOME).toBe(dshIn.profileDir);
    expect(fs.lstatSync(path.join(dshIn.profileDir, '.credentials.yaml')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(dshIn.profileDir, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(dshIn.profileDir, 'auth.json')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(dshIn.profileDir, 'providers.json')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dshIn.profileDir, 'config.json'), 'utf8'))).toEqual({
      defaultModel: 'deepseek'
    });

    // Verify fake $HOME original files remain untouched
    expect(fs.readFileSync(path.join(fakeHome, '.codex', 'auth.json'), 'utf8')).toBe('{"token":"codex-oauth"}');
    expect(fs.readFileSync(path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations', 'c1.db'), 'utf8')).toBe(
      'conv-data'
    );
  });

  it('uses env auth mode without symlinking host credentials and redacts injected secrets from events', async () => {
    const fakeHome = makeTempDir('sdr-env-home-');
    const profileRoot = makeTempDir('sdr-env-prof-');
    writeFile(path.join(fakeHome, '.claude', '.credentials.json'), '{"oauth":"host-only"}');
    writeFile(path.join(fakeHome, '.claude.json'), '{"oauthAccount":{"email":"host@example.com"}}');

    const secret = 'custom-api-secret-987654321';
    const driver = createScriptedDriver({
      scripts: {
        claude: [
          {
            sessionId: 'sess-env-1',
            turns: [
              {
                deltas: [`echoing ${secret}`],
                toolCalls: [
                  {
                    callId: 'c1',
                    toolName: 'bash',
                    outputText: `env=${secret}`
                  }
                ]
              }
            ]
          }
        ]
      }
    });

    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });
    const session = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      auth: { mode: 'env', credentials: { ANTHROPIC_API_KEY: secret } }
    });

    const openInput = driver.getLastOpenInput('claude')!;
    expect(openInput.env.ANTHROPIC_API_KEY).toBe(secret);
    expect(fs.existsSync(path.join(openInput.profileDir, '.credentials.json'))).toBe(false);
    expect(fs.existsSync(path.join(openInput.profileDir, '.claude.json'))).toBe(false);

    const events: unknown[] = [];
    session.events((ev) => events.push(ev));
    await session.prompt('test');
    await session.dispose();

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain('[REDACTED]');
  });
});

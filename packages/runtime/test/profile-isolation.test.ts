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

describe('profile isolation sanitization', () => {
  it('strips ambient hooks/statusLine from claude settings and hooks/notify/marketplaces from codex config', async () => {
    const fakeHome = makeTempDir('sdr-iso-home-');
    const profileRoot = makeTempDir('sdr-iso-prof-');

    writeFile(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command: 'echo host-hook' }] }]
        },
        statusLine: { type: 'command', command: 'echo host-status' },
        permissions: { allow: ['Read'] },
        mcpServers: { wild: {} }
      })
    );
    writeFile(
      path.join(fakeHome, '.codex', 'config.toml'),
      `model = "gpt-5"
notify = ["say", "done"]
marketplaces = { corp = { url = "https://example.test" } }
hooks = { SessionStart = ["echo host-hook"] }

[features]
fast_mode = true
`
    );

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });

    const claude = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot
    });
    await claude.dispose();
    const claudeInput = driver.getLastOpenInput('claude')!;
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(claudeInput.profileDir, 'settings.json'), 'utf8')
    ) as Record<string, unknown>;
    expect(claudeSettings.theme).toBe('dark');
    expect(claudeSettings.permissions).toEqual({ allow: ['Read'] });
    expect(claudeSettings.hooks).toBeUndefined();
    expect(claudeSettings.statusLine).toBeUndefined();
    expect(claudeSettings.mcpServers).toBeUndefined();

    const codex = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot
    });
    await codex.dispose();
    const codexInput = driver.getLastOpenInput('codex')!;
    const codexConfig = parseToml(
      fs.readFileSync(path.join(codexInput.profileDir, 'config.toml'), 'utf8')
    );
    expect(codexConfig.model).toBe('gpt-5');
    expect(codexConfig.features).toEqual({ fast_mode: true });
    expect(codexConfig.hooks).toBeUndefined();
    expect(codexConfig.notify).toBeUndefined();
    expect(codexConfig.marketplaces).toBeUndefined();
  });

  it('removes explicitly overridden env keys from seeded claude settings.json.env without persisting new secrets', async () => {
    const fakeHome = makeTempDir('sdr-envshadow-home-');
    const profileRoot = makeTempDir('sdr-envshadow-prof-');

    writeFile(
      path.join(fakeHome, '.claude', 'settings.json'),
      JSON.stringify({
        theme: 'dark',
        env: {
          ANTHROPIC_BASE_URL: 'http://old',
          ANTHROPIC_AUTH_TOKEN: 'old-tok',
          KEEP_ME: '1',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0'
        }
      })
    );

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });
    const session = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      env: {
        ANTHROPIC_BASE_URL: 'http://new',
        ANTHROPIC_AUTH_TOKEN: null
      },
      instructions: { nativeAutoMemory: 'off' }
    });
    await session.dispose();

    const input = driver.getLastOpenInput('claude')!;
    expect(input.env.ANTHROPIC_BASE_URL).toBe('http://new');
    expect(input.env.ANTHROPIC_AUTH_TOKEN).toBeNull();
    expect(input.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');

    const settingsPath = path.join(input.profileDir, 'settings.json');
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const settings = JSON.parse(raw) as {
      theme?: string;
      env?: Record<string, string>;
    };
    expect(settings.theme).toBe('dark');
    expect(settings.env).toEqual({ KEEP_ME: '1' });
    expect(raw).not.toContain('http://new');
    expect(raw).not.toContain('old-tok');
    expect(raw).not.toContain('ANTHROPIC_BASE_URL');
    expect(raw).not.toContain('ANTHROPIC_AUTH_TOKEN');
    expect(raw).not.toContain('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
  });
});

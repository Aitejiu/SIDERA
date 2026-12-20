import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RuntimeUnsupportedOptionError,
  type RuntimeId
} from '../src/contracts/index.js';
import { parseToml } from '../src/core/codecs.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';
import { createRuntime } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  if (mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function expectUnsupportedOption(
  promise: Promise<unknown>,
  expectedOption: string
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RuntimeUnsupportedOptionError);
  expect((caught as RuntimeUnsupportedOptionError).option).toBe(expectedOption);
}

function hasArgPair(args: readonly string[], first: string, second: string): boolean {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === first && args[i + 1] === second) return true;
  }
  return false;
}

describe('instruction-mount', () => {
  it('resolves systemPrompt/appendSystemPrompt across new and resume sessions including grok resume omission', async () => {
    const hostHome = makeTempDir('sdr-instr-home-');
    const profileRoot = makeTempDir('sdr-instr-prof-');
    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { PATH: process.env.PATH ?? '' }
    });

    const claudeNew = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      instructions: { systemPrompt: 'sys prompt', appendSystemPrompt: 'append text' }
    });
    await claudeNew.dispose();
    expect(driver.getLastOpenInput('claude')!.resolvedInstructions).toEqual({
      systemPrompt: 'sys prompt',
      appendSystemPrompt: 'append text'
    });

    const claudeResume = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      resume: 'claude-session-1',
      instructions: { appendSystemPrompt: 'append text' }
    });
    await claudeResume.dispose();
    expect(driver.getLastOpenInput('claude')!.resolvedInstructions).toEqual({
      appendSystemPrompt: 'append text'
    });

    const grokNew = await runtime.openSession({
      runtimeId: 'grok',
      cwd: profileRoot,
      profileRoot,
      instructions: { systemPrompt: 'grok sys', appendSystemPrompt: 'grok rules' }
    });
    await grokNew.dispose();
    expect(driver.getLastOpenInput('grok')!.resolvedInstructions).toEqual({
      systemPrompt: 'grok sys',
      appendSystemPrompt: 'grok rules'
    });

    const grokResume = await runtime.openSession({
      runtimeId: 'grok',
      cwd: profileRoot,
      profileRoot,
      resume: 'grok-session-1',
      instructions: { systemPrompt: 'grok sys', appendSystemPrompt: 'grok rules' }
    });
    await grokResume.dispose();
    expect(driver.getLastOpenInput('grok')!.resolvedInstructions).toEqual({
      systemPrompt: 'grok sys'
    });

    const agyAppend = await runtime.openSession({
      runtimeId: 'antigravity',
      cwd: profileRoot,
      profileRoot,
      instructions: { appendSystemPrompt: 'agy append' }
    });
    await agyAppend.dispose();
    expect(driver.getLastOpenInput('antigravity')!.resolvedInstructions).toEqual({
      appendSystemPrompt: 'agy append'
    });

    await expectUnsupportedOption(
      runtime.openSession({
        runtimeId: 'antigravity',
        cwd: profileRoot,
        profileRoot,
        instructions: { systemPrompt: 'not supported' }
      }),
      'systemPrompt'
    );
    await expectUnsupportedOption(
      runtime.openSession({
        runtimeId: 'codebuddy',
        cwd: profileRoot,
        profileRoot,
        instructions: { appendSystemPrompt: 'not supported' }
      }),
      'appendSystemPrompt'
    );
  });

  it('applies nativeAutoMemory=off through per-dialect hooks without rejected nativeMemoryDefault values', async () => {
    const hostHome = makeTempDir('sdr-mem-home-');
    const profileRoot = makeTempDir('sdr-mem-prof-');
    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { PATH: process.env.PATH ?? '' }
    });

    const claude = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      instructions: { nativeAutoMemory: 'off' }
    });
    await claude.dispose();
    const claudeInput = driver.getLastOpenInput('claude')!;
    expect(claudeInput.nativeMemoryDefault).toBe('off');
    expect(claudeInput.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');

    const codex = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot,
      instructions: { nativeAutoMemory: 'off' }
    });
    await codex.dispose();
    const codexInput = driver.getLastOpenInput('codex')!;
    expect(codexInput.nativeMemoryDefault).toBeUndefined();
    const codexToml = parseToml(
      fs.readFileSync(path.join(codexInput.profileDir, 'config.toml'), 'utf8')
    );
    expect((codexToml.features as { memories?: boolean } | undefined)?.memories).toBe(false);

    for (const runtimeId of ['antigravity', 'opencode', 'pi', 'dsh'] as const) {
      const session = await runtime.openSession({
        runtimeId,
        cwd: profileRoot,
        profileRoot,
        instructions: { nativeAutoMemory: 'off' }
      });
      await session.dispose();
      const input = driver.getLastOpenInput(runtimeId)!;
      expect(input.nativeMemoryDefault).toBeUndefined();
      expect(input.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
    }
  });

  it('passes native compaction tuning through codex, claude, and opencode dialect hooks', async () => {
    const hostHome = makeTempDir('sdr-cmp-home-');
    const profileRoot = makeTempDir('sdr-cmp-prof-');
    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { PATH: process.env.PATH ?? '' }
    });

    const codex = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot,
      instructions: {
        compaction: {
          autoCompactTokenLimit: 42000,
          customPrompt: 'Keep "facts"'
        }
      }
    });
    await codex.dispose();
    const codexArgs = driver.getLastOpenInput('codex')!.launchArgs;
    expect(hasArgPair(codexArgs, '-c', 'model_auto_compact_token_limit=42000')).toBe(true);
    expect(
      hasArgPair(codexArgs, '-c', `compact_prompt=${JSON.stringify('Keep "facts"')}`)
    ).toBe(true);

    const claude = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      instructions: { compaction: { autoCompactPercent: 67 } }
    });
    await claude.dispose();
    expect(driver.getLastOpenInput('claude')!.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('67');

    const opencode = await runtime.openSession({
      runtimeId: 'opencode',
      cwd: profileRoot,
      profileRoot,
      instructions: { compaction: { customPrompt: 'Summarize compactly' } }
    });
    await opencode.dispose();
    const opencodeInput = driver.getLastOpenInput('opencode')!;
    const opencodeConfig = JSON.parse(
      fs.readFileSync(
        path.join(opencodeInput.profileDir, 'xdg-config', 'opencode', 'opencode.json'),
        'utf8'
      )
    ) as {
      agent?: { compaction?: { prompt?: string } };
      agents?: { compaction?: { system?: string } };
    };
    expect(opencodeConfig.agent?.compaction?.prompt).toBe('Summarize compactly');
    expect(opencodeConfig.agents?.compaction?.system).toBe('Summarize compactly');
  });
});

describe('permission-mount', () => {
  it('validates disallowedTools, mode inherit/full-access, and native read-only paths', async () => {
    const hostHome = makeTempDir('sdr-perm-home-');
    const profileRoot = makeTempDir('sdr-perm-prof-');
    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { PATH: process.env.PATH ?? '' }
    });

    await expectUnsupportedOption(
      runtime.openSession({
        runtimeId: 'antigravity',
        cwd: profileRoot,
        profileRoot,
        permissions: { disallowedTools: ['Bash'] }
      }),
      'disallowedTools'
    );
    await expectUnsupportedOption(
      runtime.openSession({
        runtimeId: 'opencode',
        cwd: profileRoot,
        profileRoot,
        permissions: { disallowedTools: ['Bash'] }
      }),
      'disallowedTools'
    );

    const withTools = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      permissions: { disallowedTools: ['Bash', 'Edit'] }
    });
    expect(driver.getLastOpenInput('claude')!.disallowedTools).toEqual(['Bash', 'Edit']);
    await withTools.dispose();

    const inherit = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      permissions: { mode: 'inherit' }
    });
    expect(inherit.effectivePermissions).toEqual({
      requestedMode: 'inherit',
      mechanism: 'inherit'
    });
    await inherit.dispose();

    const fullAccess = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot
    });
    expect(fullAccess.effectivePermissions).toEqual({
      requestedMode: 'full-access',
      mechanism: 'bypass'
    });
    await fullAccess.dispose();

    const claudeNative = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      permissions: { mode: 'read-only' }
    });
    expect(claudeNative.effectivePermissions).toEqual({
      requestedMode: 'read-only',
      mechanism: 'native'
    });
    await claudeNative.dispose();
    const claudeNativeInput = driver.getLastOpenInput('claude')!;
    expect(hasArgPair(claudeNativeInput.launchArgs, '--permission-mode', 'plan')).toBe(true);
    expect(claudeNativeInput.env.OAR_CLAUDE_BIN).toBeUndefined();

    const claudeHostQuestions = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      userQuestions: 'host',
      permissions: { mode: 'read-only' }
    });
    expect(claudeHostQuestions.effectivePermissions).toEqual({
      requestedMode: 'read-only',
      mechanism: 'os-sandbox'
    });
    const claudeHostInput = driver.getLastOpenInput('claude')!;
    expect(hasArgPair(claudeHostInput.launchArgs, '--permission-mode', 'plan')).toBe(false);
    const claudeWrapper = claudeHostInput.env.OAR_CLAUDE_BIN;
    expect(claudeWrapper).toBe(path.join(claudeHostInput.profileDir, '.sidera-bin', 'claude'));
    expect(fs.statSync(claudeWrapper!).mode & 0o777).toBe(0o700);
    await claudeHostQuestions.dispose();
    expect(fs.existsSync(claudeWrapper!)).toBe(false);

    const codexNative = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot,
      permissions: { mode: 'read-only' }
    });
    expect(codexNative.effectivePermissions).toEqual({
      requestedMode: 'read-only',
      mechanism: 'native'
    });
    await codexNative.dispose();
    const codexInput = driver.getLastOpenInput('codex')!;
    expect(hasArgPair(codexInput.launchArgs, '-c', 'sandbox_mode="read-only"')).toBe(true);
    expect(codexInput.env.OAR_CODEX_BIN).toBeUndefined();
  });

  it('wraps non-native CLIs with 0700 OS sandbox wrappers and cleans them up on dispose', async () => {
    const hostHome = makeTempDir('sdr-osb-home-');
    const profileRoot = makeTempDir('sdr-osb-prof-');
    const driver = createScriptedDriver();
    const runtime = createRuntime({
      driver,
      hostHome,
      hostEnv: { PATH: process.env.PATH ?? '' }
    });

    const cases: Array<{ id: RuntimeId; overrideEnv: string; binary: string }> = [
      { id: 'antigravity', overrideEnv: 'OAR_ANTIGRAVITY_BIN', binary: 'agy' },
      { id: 'opencode', overrideEnv: 'OAR_OPENCODE_BIN', binary: 'opencode' },
      { id: 'pi', overrideEnv: 'OAR_PI_BIN', binary: 'pi' },
      { id: 'dsh', overrideEnv: 'OAR_DSH_BIN', binary: 'dsh' },
      { id: 'grok', overrideEnv: 'OAR_GROK_BIN', binary: 'grok' }
    ];

    for (const entry of cases) {
      const session = await runtime.openSession({
        runtimeId: entry.id,
        cwd: profileRoot,
        profileRoot,
        permissions: { mode: 'read-only' }
      });
      expect(session.effectivePermissions).toEqual({
        requestedMode: 'read-only',
        mechanism: 'os-sandbox'
      });
      await session.dispose();

      const input = driver.getLastOpenInput(entry.id)!;
      const wrapperPath = input.env[entry.overrideEnv];
      expect(wrapperPath).toBe(path.join(input.profileDir, '.sidera-bin', entry.binary));
      expect(fs.existsSync(wrapperPath!)).toBe(false);
      expect(input.env.PATH).toContain(path.join(input.profileDir, '.sidera-bin'));
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'enforces a real macOS sandbox that blocks cwd writes (even under os.tmpdir) while allowing profileDir writes',
    async () => {
      const testRoot = makeTempDir('sdr-macos-sandbox-');
      const workspace = path.join(testRoot, 'workspace');
      const writableSubdir = path.join(workspace, 'allowed-output');
      const profileRoot = path.join(testRoot, 'profiles');
      const profileDir = path.join(profileRoot, 'pi');
      const fakeHome = path.join(testRoot, 'home');
      const fakeBin = path.join(testRoot, 'fakebin');
      fs.mkdirSync(workspace, { recursive: true });
      fs.mkdirSync(writableSubdir, { recursive: true });
      fs.mkdirSync(profileRoot, { recursive: true });
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'existing.txt'), 'original', 'utf8');

      const probePath = path.join(testRoot, 'sandbox-probe.mjs');
      writeFile(
        probePath,
        `import fs from 'node:fs';
import path from 'node:path';
const cwd = ${JSON.stringify(workspace)};
const writableSubdir = ${JSON.stringify(writableSubdir)};
const profileDir = ${JSON.stringify(profileDir)};
const out = {};
const attempt = (fn) => {
  try {
    fn();
    return 'ok';
  } catch (error) {
    return { code: error?.code ?? null, message: String(error?.message ?? error) };
  }
};
out.writeNew = attempt(() => fs.writeFileSync(path.join(cwd, 'hacked.txt'), 'hacked'));
out.modifyExisting = attempt(() => fs.writeFileSync(path.join(cwd, 'existing.txt'), 'tampered'));
out.writeAllowedSubdir = attempt(() =>
  fs.writeFileSync(path.join(writableSubdir, 'allowed.txt'), 'allowed')
);
out.writeProfile = attempt(() => {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'session.db'), 'profile-state');
});
process.stdout.write(JSON.stringify(out));
`
      );
      const fakePi = path.join(fakeBin, 'pi');
      const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
      writeFile(
        fakePi,
        `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(probePath)} "$@"\n`,
        0o755
      );

      const driver = createScriptedDriver();
      const runtime = createRuntime({
        driver,
        hostHome: fakeHome,
        hostEnv: {
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`
        }
      });
      const session = await runtime.openSession({
        runtimeId: 'pi',
        cwd: workspace,
        profileRoot,
        permissions: { mode: 'read-only', writablePaths: [writableSubdir] }
      });
      const input = driver.getLastOpenInput('pi')!;
      const wrapperPath = input.env.OAR_PI_BIN;
      expect(wrapperPath).toBe(path.join(input.profileDir, '.sidera-bin', 'pi'));
      expect(fs.statSync(wrapperPath!).mode & 0o777).toBe(0o700);
      const wrapperSource = fs.readFileSync(wrapperPath!, 'utf8');
      expect(wrapperSource).toContain(fakePi);

      const run = spawnSync(wrapperPath!, [], {
        cwd: workspace,
        env: { ...process.env, PATH: input.env.PATH ?? process.env.PATH ?? '' },
        encoding: 'utf8',
        timeout: 15_000
      });
      expect(run.status, `stderr=${run.stderr}`).toBe(0);
      const result = JSON.parse(run.stdout) as {
        writeNew: string | { code: string | null; message: string };
        modifyExisting: string | { code: string | null; message: string };
        writeAllowedSubdir: string;
        writeProfile: string;
      };

      expect(result.writeNew).not.toBe('ok');
      expect(typeof result.writeNew).toBe('object');
      expect(result.modifyExisting).not.toBe('ok');
      expect(typeof result.modifyExisting).toBe('object');
      expect(result.writeAllowedSubdir).toBe('ok');
      expect(result.writeProfile).toBe('ok');

      expect(fs.existsSync(path.join(workspace, 'hacked.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(workspace, 'existing.txt'), 'utf8')).toBe('original');
      expect(fs.readFileSync(path.join(writableSubdir, 'allowed.txt'), 'utf8')).toBe('allowed');
      expect(fs.readFileSync(path.join(profileDir, 'session.db'), 'utf8')).toBe('profile-state');

      await session.dispose();
      expect(fs.existsSync(wrapperPath!)).toBe(false);
    }
  );
});

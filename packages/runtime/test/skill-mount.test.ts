import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeMountError } from '../src/contracts/index.js';
import { parseToml } from '../src/core/codecs.js';
import { createScriptedDriver } from '../src/drivers/scripted/index.js';
import { createRuntime } from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(
  parentDir: string,
  slug: string,
  frontmatterName: string = slug
): string {
  const dir = path.join(parentDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${frontmatterName}\ndescription: ${slug} test skill\n---\n\n# ${frontmatterName}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'payload.txt'), `payload-${slug}`, 'utf8');
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('skill-mount', () => {
  it('softlinks 35+ skills without copying and prunes stale profile symlinks without touching real dirs or sources', async () => {
    const hostHome = makeTempDir('sdr-skill-home-');
    const profileRoot = makeTempDir('sdr-skill-prof-');
    const sourceRoot = makeTempDir('sdr-skill-src-');

    const slugs = Array.from({ length: 35 }, (_, index) => `skill-${String(index + 1).padStart(2, '0')}`);
    const entries = slugs.map((slug) => ({
      slug,
      sourceDir: writeSkill(sourceRoot, slug)
    }));

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome, hostEnv: {} });

    const first = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      skills: { entries }
    });
    await first.dispose();

    const firstProfileDir = driver.getLastOpenInput('claude')!.profileDir;
    const skillsDir = path.join(firstProfileDir, 'skills');
    expect(fs.readdirSync(skillsDir).sort()).toEqual([...slugs].sort());
    for (const entry of entries) {
      const linkPath = path.join(skillsDir, entry.slug);
      const stat = fs.lstatSync(linkPath);
      expect(stat.isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe(path.resolve(entry.sourceDir));
      expect(fs.readFileSync(path.join(linkPath, 'SKILL.md'), 'utf8')).toContain(
        `name: ${entry.slug}`
      );
    }

    // A real directory placed inside the profile skills dir must never be removed.
    const realDir = path.join(skillsDir, 'real-untouched-dir');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'sentinel.txt'), 'keep-me', 'utf8');

    const reduced = entries.slice(0, 7);
    const second = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: reduced }
    });
    await second.dispose();

    const remaining = fs.readdirSync(skillsDir).sort();
    expect(remaining).toEqual(['real-untouched-dir', ...reduced.map((entry) => entry.slug)].sort());
    for (const entry of entries.slice(7)) {
      expect(() => fs.lstatSync(path.join(skillsDir, entry.slug))).toThrow();
      // Source skill directories and files stay 100% intact after symlink pruning.
      expect(fs.readFileSync(path.join(entry.sourceDir, 'SKILL.md'), 'utf8')).toContain(
        `name: ${entry.slug}`
      );
      expect(fs.readFileSync(path.join(entry.sourceDir, 'payload.txt'), 'utf8')).toBe(
        `payload-${entry.slug}`
      );
    }
    expect(fs.readFileSync(path.join(realDir, 'sentinel.txt'), 'utf8')).toBe('keep-me');
  });

  it('rejects unsafe slugs, duplicates, and missing SKILL.md clearly', async () => {
    const hostHome = makeTempDir('sdr-skill-bad-home-');
    const profileRoot = makeTempDir('sdr-skill-bad-prof-');
    const sourceRoot = makeTempDir('sdr-skill-bad-src-');
    const validDir = writeSkill(sourceRoot, 'valid');
    const emptyDir = path.join(sourceRoot, 'empty-skill');
    fs.mkdirSync(emptyDir, { recursive: true });

    const runtime = createRuntime({
      driver: createScriptedDriver(),
      hostHome,
      hostEnv: {}
    });

    const openWith = (entries: readonly { readonly slug: string; readonly sourceDir: string }[]) =>
      runtime.openSession({
        runtimeId: 'claude',
        cwd: profileRoot,
        profileRoot,
        skills: { entries }
      });

    for (const badSlug of ['', '../escape', 'a/b', 'a\\b', 'bad\0slug', '.', 'x..y']) {
      await expect(openWith([{ slug: badSlug, sourceDir: validDir }])).rejects.toBeInstanceOf(
        RuntimeMountError
      );
    }
    await expect(
      openWith([
        { slug: 'dup', sourceDir: validDir },
        { slug: 'dup', sourceDir: validDir }
      ])
    ).rejects.toBeInstanceOf(RuntimeMountError);
    await expect(openWith([{ slug: 'missing', sourceDir: emptyDir }])).rejects.toBeInstanceOf(
      RuntimeMountError
    );
    await expect(
      openWith([{ slug: 'relative', sourceDir: 'relative/path' }])
    ).rejects.toBeInstanceOf(RuntimeMountError);
  });

  it('isolates 75+ ambient host skills across antigravity, codex, claude, and opencode', async () => {
    const fakeHome = makeTempDir('sdr-skill-wild-home-');
    const profileRoot = makeTempDir('sdr-skill-wild-prof-');
    const selectedRoot = makeTempDir('sdr-skill-chosen-');

    for (let i = 1; i <= 80; i += 1) {
      writeSkill(path.join(fakeHome, '.agents', 'skills'), `wild-${String(i).padStart(3, '0')}`);
    }
    for (let i = 1; i <= 5; i += 1) {
      writeSkill(path.join(fakeHome, '.claude', 'skills'), `claude-wild-${i}`);
      writeSkill(path.join(fakeHome, '.codex', 'skills'), `codex-wild-${i}`);
    }
    // Directory name differs from frontmatter name; both must be denied for claude.
    writeSkill(path.join(fakeHome, '.claude', 'skills'), 'alias-dir', 'alias-name');

    const selected = [
      { slug: 'chosen-alpha', sourceDir: writeSkill(selectedRoot, 'chosen-alpha') },
      { slug: 'chosen-beta', sourceDir: writeSkill(selectedRoot, 'chosen-beta') }
    ];
    const selectedSlugs = selected.map((entry) => entry.slug);

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });

    // 1. antigravity: isolated HOME isolates ambient skills naturally.
    const agy = await runtime.openSession({
      runtimeId: 'antigravity',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected }
    });
    await agy.dispose();
    const agyInput = driver.getLastOpenInput('antigravity')!;
    const agySkillsDir = path.join(agyInput.profileDir, 'home', '.gemini', 'config', 'skills');
    expect(fs.readdirSync(agySkillsDir).sort()).toEqual([...selectedSlugs].sort());
    for (const entry of selected) {
      expect(fs.lstatSync(path.join(agySkillsDir, entry.slug)).isSymbolicLink()).toBe(true);
    }
    expect(fs.readdirSync(path.join(agyInput.profileDir, 'home', '.agents', 'skills'))).toEqual([]);
    expect(agyInput.env.HOME).toBe(path.join(agyInput.profileDir, 'home'));

    // 2. codex: config.toml writes skills.config path+enabled=false for every unselected wild skill.
    const codex = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected }
    });
    await codex.dispose();
    const codexInput = driver.getLastOpenInput('codex')!;
    expect(fs.readdirSync(path.join(codexInput.profileDir, 'skills')).sort()).toEqual(
      [...selectedSlugs].sort()
    );
    const codexToml = parseToml(
      fs.readFileSync(path.join(codexInput.profileDir, 'config.toml'), 'utf8')
    );
    const codexSkillConfig = (codexToml.skills as { config?: Array<{ path: string; enabled: boolean }> })
      ?.config;
    expect(codexSkillConfig).toBeDefined();
    expect(codexSkillConfig).toHaveLength(85);
    expect(codexSkillConfig!.every((item) => item.enabled === false)).toBe(true);
    const codexPaths = new Set(codexSkillConfig!.map((item) => item.path));
    expect(codexPaths.has(path.join(fakeHome, '.agents', 'skills', 'wild-001', 'SKILL.md'))).toBe(true);
    expect(codexPaths.has(path.join(fakeHome, '.codex', 'skills', 'codex-wild-1', 'SKILL.md'))).toBe(true);
    expect(codexPaths.has(path.join(selected[0]!.sourceDir, 'SKILL.md'))).toBe(false);

    // 3. claude: settings.json permissions.deny denies every unselected wild name.
    const claude = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected }
    });
    await claude.dispose();
    const claudeInput = driver.getLastOpenInput('claude')!;
    expect(fs.readdirSync(path.join(claudeInput.profileDir, 'skills')).sort()).toEqual(
      [...selectedSlugs].sort()
    );
    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(claudeInput.profileDir, 'settings.json'), 'utf8')
    ) as { permissions?: { deny?: string[] } };
    const deny = claudeSettings.permissions?.deny ?? [];
    // 80 + 5 + 1 alias directory (with an extra frontmatter name) = 87 unselected names, 2 rules each.
    expect(deny).toContain('Skill(wild-001)');
    expect(deny).toContain('Skill(wild-001 *)');
    expect(deny).toContain('Skill(claude-wild-1)');
    expect(deny).toContain('Skill(alias-dir)');
    expect(deny).toContain('Skill(alias-name *)');
    expect(deny).not.toContain('Skill(chosen-alpha)');
    expect(deny).toHaveLength(87 * 2);

    // 4. opencode: opencode.json permission.skill allows only selected slugs and denies '*'.
    const opencode = await runtime.openSession({
      runtimeId: 'opencode',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected }
    });
    await opencode.dispose();
    const opencodeInput = driver.getLastOpenInput('opencode')!;
    expect(
      fs.readdirSync(path.join(opencodeInput.profileDir, 'xdg-config', 'opencode', 'skills')).sort()
    ).toEqual([...selectedSlugs].sort());
    const opencodeConfig = JSON.parse(
      fs.readFileSync(
        path.join(opencodeInput.profileDir, 'xdg-config', 'opencode', 'opencode.json'),
        'utf8'
      )
    ) as { permission?: { skill?: Record<string, string> } };
    expect(opencodeConfig.permission?.skill).toEqual({
      '*': 'deny',
      'chosen-alpha': 'allow',
      'chosen-beta': 'allow'
    });

    // Host original wild skills remain untouched.
    expect(
      fs.existsSync(path.join(fakeHome, '.agents', 'skills', 'wild-080', 'SKILL.md'))
    ).toBe(true);
  });

  it('isolates pi ambient ~/.agents/skills via negative settings.json skills overrides', async () => {
    const fakeHome = makeTempDir('sdr-pi-skill-home-');
    const profileRoot = makeTempDir('sdr-pi-skill-prof-');
    const selectedRoot = makeTempDir('sdr-pi-skill-src-');
    const wildA = writeSkill(path.join(fakeHome, '.agents', 'skills'), 'wild-a');
    writeSkill(path.join(fakeHome, '.agents', 'skills'), 'selected-b');
    const selectedB = writeSkill(selectedRoot, 'selected-b');

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });
    const session = await runtime.openSession({
      runtimeId: 'pi',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: [{ slug: 'selected-b', sourceDir: selectedB }] }
    });
    await session.dispose();

    const input = driver.getLastOpenInput('pi')!;
    expect(fs.lstatSync(path.join(input.profileDir, 'skills', 'selected-b')).isSymbolicLink()).toBe(
      true
    );
    const settings = JSON.parse(
      fs.readFileSync(path.join(input.profileDir, 'settings.json'), 'utf8')
    ) as { skills?: string[] };
    expect(settings.skills).toEqual([`-${path.join(wildA, 'SKILL.md')}`]);
    expect(JSON.stringify(settings.skills)).not.toContain('selected-b');
  });

  it('respects isolateAmbientSkills=false and keeps entries mounted', async () => {
    const fakeHome = makeTempDir('sdr-skill-noiso-home-');
    const profileRoot = makeTempDir('sdr-skill-noiso-prof-');
    const selectedRoot = makeTempDir('sdr-skill-noiso-src-');
    writeSkill(path.join(fakeHome, '.agents', 'skills'), 'wild-keep-visible');
    const selected = [{ slug: 'only-one', sourceDir: writeSkill(selectedRoot, 'only-one') }];

    const driver = createScriptedDriver();
    const runtime = createRuntime({ driver, hostHome: fakeHome, hostEnv: {} });

    const session = await runtime.openSession({
      runtimeId: 'codex',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected, isolateAmbientSkills: false }
    });
    await session.dispose();
    const codexInput = driver.getLastOpenInput('codex')!;
    expect(fs.lstatSync(path.join(codexInput.profileDir, 'skills', 'only-one')).isSymbolicLink()).toBe(
      true
    );
    expect(fs.existsSync(path.join(codexInput.profileDir, 'config.toml'))).toBe(false);

    const claude = await runtime.openSession({
      runtimeId: 'claude',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected, isolateAmbientSkills: false }
    });
    await claude.dispose();
    const claudeInput = driver.getLastOpenInput('claude')!;
    expect(fs.existsSync(path.join(claudeInput.profileDir, 'settings.json'))).toBe(false);

    const opencode = await runtime.openSession({
      runtimeId: 'opencode',
      cwd: profileRoot,
      profileRoot,
      skills: { entries: selected, isolateAmbientSkills: false }
    });
    await opencode.dispose();
    const opencodeInput = driver.getLastOpenInput('opencode')!;
    expect(
      fs.existsSync(path.join(opencodeInput.profileDir, 'xdg-config', 'opencode', 'opencode.json'))
    ).toBe(false);
  });
});

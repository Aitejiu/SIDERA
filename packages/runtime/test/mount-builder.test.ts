import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeMountError } from '../src/contracts/index.js';
import { parseToml } from '../src/core/codecs.js';
import { MountBuilder } from '../src/core/mount-builder.js';
import { createRedactor } from '../src/core/redaction.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('MountBuilder', () => {
  it('deep-merges multiple module patches into the same JSON, TOML, and env-JSON targets with 0600 mode', () => {
    const hostHome = makeTempDir('sdr-host-');
    const profileRoot = makeTempDir('sdr-profile-');
    fs.mkdirSync(path.join(hostHome, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(hostHome, '.codex', 'config.toml'),
      'model = "base-model"\n[mcp_servers.wild]\ncommand = "wild"\n[features]\nplugins = true\nskills = true\nkeep = true\n',
      'utf8'
    );

    const builder = new MountBuilder({
      profileRoot,
      runtimeId: 'codex',
      hostHome,
      hostEnv: { PATH: '/usr/local/bin' },
      redactor: createRedactor()
    });

    // Patch buffered before seed must still survive on top of seed!
    builder.mergeToml('config.toml', { skills: { config: [{ path: '/a', enabled: false }] } });
    builder.seedSanitizedConfig({
      sourceRelPath: '.codex/config.toml',
      targetRelPath: 'config.toml',
      format: 'toml',
      omitKeys: ['mcp_servers', 'plugins', 'skills'],
      omitNestedKeys: [
        ['features', 'plugins'],
        ['features', 'skills']
      ]
    });
    builder.mergeToml('config.toml', { approval_policy: 'never' });

    builder.mergeJson('settings.json', { permissions: { deny: ['Skill(a)'] } });
    builder.mergeJson('settings.json', { permissions: { allow: ['Skill(b)'] }, theme: 'dark' });

    builder.mergeEnvJson('OPENCODE_CONFIG_CONTENT', { permission: { skill: { '*': 'deny' } } });
    builder.mergeEnvJson('OPENCODE_CONFIG_CONTENT', { agent: { compaction: { prompt: 'keep facts' } } });

    const committed = builder.commit();

    const tomlPath = path.join(committed.profileDir, 'config.toml');
    const parsedToml = parseToml(fs.readFileSync(tomlPath, 'utf8'));
    expect(parsedToml.model).toBe('base-model');
    expect(parsedToml.approval_policy).toBe('never');
    expect(parsedToml.mcp_servers).toBeUndefined();
    expect(parsedToml.features).toEqual({ keep: true });
    expect(parsedToml.skills).toEqual({ config: [{ path: '/a', enabled: false }] });
    expect(fs.statSync(tomlPath).mode & 0o777).toBe(0o600);

    const jsonPath = path.join(committed.profileDir, 'settings.json');
    expect(JSON.parse(fs.readFileSync(jsonPath, 'utf8'))).toEqual({
      permissions: { deny: ['Skill(a)'], allow: ['Skill(b)'] },
      theme: 'dark'
    });
    expect(fs.statSync(jsonPath).mode & 0o777).toBe(0o600);

    expect(JSON.parse(committed.env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      permission: { skill: { '*': 'deny' } },
      agent: { compaction: { prompt: 'keep facts' } }
    });
  });

  it('replaces symlinks safely via lstat+unlink without touching source targets and rejects real dirs', () => {
    const hostHome = makeTempDir('sdr-sym-host-');
    const profileRoot = makeTempDir('sdr-sym-prof-');
    const sourceDirA = path.join(hostHome, 'source-a');
    const sourceDirB = path.join(hostHome, 'source-b');
    fs.mkdirSync(sourceDirA, { recursive: true });
    fs.mkdirSync(sourceDirB, { recursive: true });
    const sentinelA = path.join(sourceDirA, 'keep.txt');
    const sentinelB = path.join(sourceDirB, 'keep.txt');
    fs.writeFileSync(sentinelA, 'A-INTACT', 'utf8');
    fs.writeFileSync(sentinelB, 'B-INTACT', 'utf8');

    const first = new MountBuilder({
      profileRoot,
      runtimeId: 'demo',
      hostHome,
      hostEnv: {},
      redactor: createRedactor()
    });
    first.ensureSymlink(sourceDirA, 'linked-dir');
    const committed1 = first.commit();
    const linkPath = path.join(committed1.profileDir, 'linked-dir');
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkPath)).toBe(sourceDirA);

    // Refresh symlink to point to B; A's files must remain completely untouched
    const second = new MountBuilder({
      profileRoot,
      runtimeId: 'demo',
      hostHome,
      hostEnv: {},
      redactor: createRedactor()
    });
    second.ensureSymlink(sourceDirB, 'linked-dir');
    second.commit();
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(linkPath)).toBe(sourceDirB);
    expect(fs.readFileSync(sentinelA, 'utf8')).toBe('A-INTACT');
    expect(fs.readFileSync(sentinelB, 'utf8')).toBe('B-INTACT');

    // Real directory collision must throw instead of deleting recursively
    const realDirPath = path.join(committed1.profileDir, 'real-dir');
    fs.mkdirSync(realDirPath, { recursive: true });
    fs.writeFileSync(path.join(realDirPath, 'stay.txt'), 'safe', 'utf8');

    const third = new MountBuilder({
      profileRoot,
      runtimeId: 'demo',
      hostHome,
      hostEnv: {},
      redactor: createRedactor()
    });
    third.ensureSymlink(sourceDirA, 'real-dir');
    expect(() => third.commit()).toThrow(RuntimeMountError);
    expect(fs.existsSync(path.join(realDirPath, 'stay.txt'))).toBe(true);
  });

  it('rejects path traversal and runs disposers LIFO idempotently', async () => {
    const hostHome = makeTempDir('sdr-disp-host-');
    const profileRoot = makeTempDir('sdr-disp-prof-');
    const builder = new MountBuilder({
      profileRoot,
      runtimeId: 'demo',
      hostHome,
      hostEnv: {},
      redactor: createRedactor()
    });

    expect(() => builder.resolveProfilePath('../escape')).toThrow(RuntimeMountError);
    expect(() => builder.ensureDir('../escape')).toThrow(RuntimeMountError);

    const order: string[] = [];
    builder.addDisposer(() => {
      order.push('first');
    });
    builder.addDisposer(async () => {
      order.push('second');
    });
    builder.addDisposer(() => {
      order.push('third');
    });

    await builder.dispose();
    await builder.dispose();
    expect(order).toEqual(['third', 'second', 'first']);
  });
});

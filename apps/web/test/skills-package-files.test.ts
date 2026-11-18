import { describe, expect, it } from 'vitest';

import {
  buildPackageTree,
  formatBytes,
  normalizePackageFiles,
  templateSkillMd
} from '../src/features/skills/packageFiles.js';

const encoder = new TextEncoder();

describe('Skill package file preparation', () => {
  it('strips a selected directory root, preserves nested paths and keeps binary bytes as base64', () => {
    const binary = new Uint8Array([0xff, 0x00, 0xfe, 0x01]);
    const files = normalizePackageFiles([
      { path: 'demo-skill/SKILL.md', bytes: encoder.encode('---\nname: demo-skill\ndescription: Demo\n---\n\nBody\n') },
      { path: 'demo-skill/scripts/run.sh', bytes: encoder.encode('#!/bin/sh\necho ok\n') },
      { path: 'demo-skill/assets/logo.bin', bytes: binary }
    ]);
    expect(files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'assets/logo.bin',
      'scripts/run.sh'
    ]);
    expect(files.find((file) => file.path === 'assets/logo.bin')).toMatchObject({
      encoding: 'base64',
      content: Buffer.from(binary).toString('base64'),
      size: 4,
      editable: false
    });
    expect(files.find((file) => file.path === 'scripts/run.sh')).toMatchObject({
      encoding: 'utf8',
      content: '#!/bin/sh\necho ok\n',
      editable: true
    });
    expect(files.find((file) => file.path === 'SKILL.md')?.size).toBe(
      encoder.encode('---\nname: demo-skill\ndescription: Demo\n---\n\nBody\n').length
    );
  });

  it('preserves the original bytes of an untouched UTF-8 BOM auxiliary file', () => {
    const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]);
    const files = normalizePackageFiles([
      { path: 'demo/SKILL.md', bytes: encoder.encode('---\nname: demo\ndescription: Demo\n---\n') },
      { path: 'demo/assets/notes.txt', bytes: bomBytes }
    ]);
    const note = files.find((file) => file.path === 'assets/notes.txt');
    expect(note).toMatchObject({ encoding: 'utf8', editable: true });
    expect(note?.content).toBe('\uFEFFa\n');
    expect(Array.from(encoder.encode(note?.content ?? ''))).toEqual(Array.from(bomBytes));
  });

  it('keeps explicit root-level paths when no common directory was selected', () => {
    const files = normalizePackageFiles([
      { path: 'SKILL.md', bytes: encoder.encode('---\nname: one\ndescription: One\n---\n') },
      { path: 'notes.txt', bytes: encoder.encode('note') }
    ]);
    expect(files.map((file) => file.path)).toEqual(['SKILL.md', 'notes.txt']);
  });

  it('builds a tree with SKILL.md first and expandable directories', () => {
    const files = normalizePackageFiles([
      { path: 'demo/SKILL.md', bytes: encoder.encode('---\nname: demo\ndescription: Demo\n---\n') },
      { path: 'demo/scripts/run.sh', bytes: encoder.encode('run') },
      { path: 'demo/assets/logo.bin', bytes: new Uint8Array([1, 2]) }
    ]);
    const tree = buildPackageTree(files);
    expect(tree[0]).toMatchObject({ type: 'file', path: 'SKILL.md' });
    expect(tree.slice(1).map((node) => node.type)).toEqual(['directory', 'directory']);
    expect(tree[1]).toMatchObject({
      type: 'directory',
      name: 'assets',
      children: [{ type: 'file', path: 'assets/logo.bin' }]
    });
    expect(tree[2]).toMatchObject({
      type: 'directory',
      name: 'scripts',
      children: [{ type: 'file', path: 'scripts/run.sh' }]
    });
  });

  it('generates a server-valid SKILL.md shape without claiming to validate it client-side', () => {
    const draft = templateSkillMd('Demo Skill', '本地演示');
    expect(draft.startsWith('---\nname: demo-skill\ndescription: "本地演示"\n---\n')).toBe(true);
    expect(draft).toContain('# Demo Skill');
    expect(templateSkillMd('', '')).toContain('name: new-skill');
    expect(formatBytes(1024)).toBe('1 KiB');
    expect(formatBytes(1536)).toBe('1.5 KiB');
  });
});

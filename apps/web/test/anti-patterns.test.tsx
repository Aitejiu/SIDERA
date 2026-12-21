import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(webRoot, 'src');

function walk(dir: string, files: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, files);
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

describe('L4-B static engineering anti-pattern gate', () => {
  const files = walk(srcDir);
  const sources = files.map((file) => ({
    file: path.relative(webRoot, file),
    content: fs.readFileSync(file, 'utf8')
  }));

  it('scans apps/web/src/** and asserts zero native select, alert/confirm/prompt, and transition: all', () => {
    const violations: string[] = [];
    const rules: readonly { readonly label: string; readonly regex: RegExp }[] = [
      { label: 'native <select> element', regex: /<select\b/i },
      { label: 'window.confirm(', regex: /window\.confirm\s*\(/ },
      { label: 'window.alert(', regex: /window\.alert\s*\(/ },
      { label: 'window.prompt(', regex: /window\.prompt\s*\(/ },
      { label: 'transition: all', regex: /transition\s*:\s*all\b/i }
    ];
    for (const source of sources) {
      for (const rule of rules) {
        if (rule.regex.test(source.content)) {
          violations.push(`${source.file}: forbidden ${rule.label}`);
        }
      }
    }
    expect(files.length).toBeGreaterThan(10);
    expect(violations).toEqual([]);
  });

  it('keeps browser sources free of Node SDK imports and sibling panel imports', () => {
    const violations: string[] = [];
    const panelsDir = path.join(srcDir, 'panels');
    for (const source of sources) {
      const fullPath = path.join(webRoot, source.file);
      if (/from\s+['"]@sidera\/(?:runtime|agent|orchestration)(?:\/[^'"]*)?['"]/.test(source.content)) {
        violations.push(`${source.file}: forbidden @sidera Node SDK import`);
      }
      if (fullPath.startsWith(`${panelsDir}${path.sep}`)) {
        const fromPanel = path.relative(panelsDir, fullPath).split(path.sep)[0];
        const importRegex = /from\s+['"](\.[^'"]+)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = importRegex.exec(source.content)) !== null) {
          const target = path.resolve(path.dirname(fullPath), match[1]!);
          if (target.startsWith(`${panelsDir}${path.sep}`)) {
            const toPanel = path.relative(panelsDir, target).split(path.sep)[0];
            if (fromPanel && toPanel && fromPanel !== toPanel) {
              violations.push(`${source.file}: imports sibling panel ${toPanel}`);
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('declares the dual-theme tokens and inner focus ring in stylesheets', () => {
    const tokens = fs.readFileSync(path.join(srcDir, 'styles', 'tokens.css'), 'utf8');
    for (const token of [
      '--paper',
      '--panel',
      '--nav',
      '--soft',
      '--hover',
      '--text',
      '--sub',
      '--edge',
      '--ink',
      '--accent',
      '--wash',
      '--ok',
      '--bad',
      '--warn',
      '--lift'
    ]) {
      expect(tokens).toContain(token);
    }
    expect(tokens).toMatch(/\.dark\s*\{/);
    expect(tokens).toMatch(/:focus-visible\s*\{[\s\S]*outline:\s*2px solid var\(--accent\)/);
    expect(tokens).toMatch(/outline-offset:\s*-2px/);
  });
});

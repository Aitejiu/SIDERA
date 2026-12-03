import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const scriptPath = fileURLToPath(new URL('../../../scripts/check-boundaries.mjs', import.meta.url));
const temporaryDirectories: string[] = [];

interface FixtureOptions {
  readonly runtimeIndex?: string;
  readonly runtimeModule?: string;
  readonly runtimeHelpers?: string;
  readonly catalogIndex?: string;
  readonly runtimeDependencies?: Record<string, string>;
}

function writeFixtureFile(root: string, relativePath: string, content: string): void {
  const filePath = path.join(root, relativePath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function createFixture(options: FixtureOptions = {}): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workbench-boundary-'));
  temporaryDirectories.push(root);

  writeFixtureFile(
    root,
    'package.json',
    JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*', 'apps/*'] })
  );

  const modules = [
    ['packages/runtime', '@workbench/runtime'],
    ['packages/catalog', '@workbench/catalog'],
    ['packages/chat', '@workbench/chat'],
    ['apps/server', '@workbench/server'],
    ['apps/web', '@workbench/web']
  ] as const;

  for (const [directory, name] of modules) {
    writeFixtureFile(
      root,
      `${directory}/package.json`,
      JSON.stringify({
        name,
        private: true,
        ...(directory === 'packages/runtime' && options.runtimeDependencies
          ? { dependencies: options.runtimeDependencies }
          : {})
      })
    );
    writeFixtureFile(root, `${directory}/ARCHITECTURE.md`, `# ${name}\n`);
  }

  writeFixtureFile(
    root,
    'packages/runtime/src/index.ts',
    options.runtimeIndex ?? "export * from './module.js';\n"
  );
  writeFixtureFile(
    root,
    'packages/runtime/src/module.ts',
    options.runtimeModule ?? 'export const runtimeValue = 1;\n'
  );
  if (options.runtimeHelpers !== undefined) {
    writeFixtureFile(root, 'packages/runtime/src/helpers/index.ts', options.runtimeHelpers);
  }
  writeFixtureFile(
    root,
    'packages/catalog/src/index.ts',
    options.catalogIndex ?? 'export const catalogValue = 1;\n'
  );
  writeFixtureFile(root, 'packages/chat/src/index.ts', 'export const chatValue = 1;\n');
  writeFixtureFile(root, 'apps/server/src/index.ts', 'export const serverValue = 1;\n');
  writeFixtureFile(root, 'apps/web/src/index.ts', 'export const webValue = 1;\n');

  return root;
}

function runBoundaryCheck(root: string): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [scriptPath, root], {
    encoding: 'utf8',
    cwd: root
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('boundary checker', () => {
  it('accepts a minimal valid fixture and follows .js specifiers to .ts implementations', () => {
    const result = runBoundaryCheck(createFixture());
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toContain('Boundary check passed');
  });

  it('resolves a directory entry only through its index file', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './helpers';\n",
        runtimeHelpers: 'export const helperValue = 1;\n'
      })
    );
    expect(result.status, String(result.stderr)).toBe(0);
    expect(result.stdout).toContain('Boundary check passed');
  });

  it('rejects a forbidden import inside a directory entry implementation', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './helpers';\n",
        runtimeHelpers: "import 'fastify';\nexport const helperValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('public runtime entry graph may not import');
  });

  it('rejects a forbidden import inside a public graph implementation', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeModule: "import 'fastify';\nexport const runtimeValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('public runtime entry graph may not import');
  });

  it('rejects a cross-module dependency that the rules forbid', () => {
    const result = runBoundaryCheck(
      createFixture({
        catalogIndex: "import '@workbench/chat';\nexport const catalogValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("module 'catalog' may not depend on 'chat'");
  });

  it('rejects an absolute sibling-repository import', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "import '/Users/aitejiu/sidera/packages/agents/x';\nexport const runtimeValue = 1;\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('imports an absolute path');
  });

  it('rejects an unresolved relative import in a public graph', () => {
    const result = runBoundaryCheck(
      createFixture({
        runtimeIndex: "export * from './missing.js';\n"
      })
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot resolve './missing.js'");
  });

  it('rejects deep package imports and cross-repository file dependencies', () => {
    const deepImport = runBoundaryCheck(
      createFixture({
        catalogIndex: "import '@workbench/runtime/internal';\nexport const catalogValue = 1;\n"
      })
    );
    expect(deepImport.status).toBe(1);
    expect(deepImport.stderr).toContain('deep-imports');

    const fileDependency = runBoundaryCheck(
      createFixture({
        runtimeDependencies: { 'sidera-agents': 'file:../sidera/packages/agents' }
      })
    );
    expect(fileDependency.status).toBe(1);
    expect(fileDependency.stderr).toContain('cross-repository');
  });
});

const REQUIRED_EXPORT_IGNORE_ENTRIES = [
  'docs/private',
  'AGENTS.md',
  'REVIEW.md',
  '.gitattributes'
] as const;

function collectExportedPublicMarkdownFiles(root: string): string[] {
  const candidates = [path.join(root, 'README.md'), path.join(root, 'ARCHITECTURE.md')];

  const apiDir = path.join(root, 'docs', 'api');
  if (existsSync(apiDir)) {
    for (const entry of readdirSync(apiDir).sort()) {
      if (entry.endsWith('.md')) candidates.push(path.join(apiDir, entry));
    }
  }

  for (const parent of ['apps', 'packages'] as const) {
    const parentDir = path.join(root, parent);
    if (!existsSync(parentDir)) continue;
    for (const child of readdirSync(parentDir).sort()) {
      for (const name of ['ARCHITECTURE.md', 'README.md'] as const) {
        const candidate = path.join(parentDir, child, name);
        if (existsSync(candidate)) candidates.push(candidate);
      }
    }
  }

  return candidates.filter((filePath) => existsSync(filePath));
}

function parseGitattributesExportIgnores(root: string): string[] | undefined {
  const gitattributesPath = path.join(root, '.gitattributes');
  if (!existsSync(gitattributesPath)) return undefined;
  const entries: string[] = [];
  for (const rawLine of readFileSync(gitattributesPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = line.split(/\s+/);
    if (tokens.slice(1).includes('export-ignore')) {
      const normalized = tokens[0]!.replace(/^\/+/, '').replace(/\/+$/, '');
      if (normalized) entries.push(normalized);
    }
  }
  return entries;
}

function isExportIgnoredTarget(
  root: string,
  targetPath: string,
  ignoredEntries: readonly string[]
): boolean {
  const rel = path.relative(root, targetPath).replaceAll('\\', '/');
  return ignoredEntries.some((entry) => rel === entry || rel.startsWith(`${entry}/`));
}

function stripFencedCodeBlocks(markdown: string): string {
  const out: string[] = [];
  let fenceChar: '`' | '~' | undefined;
  let fenceLen = 0;

  for (const line of markdown.split(/\r?\n/)) {
    if (fenceChar === undefined) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        fenceChar = open[1]![0] as '`' | '~';
        fenceLen = open[1]!.length;
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function stripInlineCodeSpans(text: string): string {
  return text
    .split(/(\r?\n\s*\r?\n)/)
    .map((chunk) =>
      chunk.replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, (match) => ' '.repeat(match.length))
    )
    .join('');
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of stripFencedCodeBlocks(markdown).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const slug = match[1]!
      .toLowerCase()
      .replace(/[`*_~]/g, '')
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-');
    if (slug) slugs.add(slug);
  }
  return slugs;
}

type ExtractedMarkdownLink =
  | { readonly kind: 'target'; readonly rawTarget: string }
  | { readonly kind: 'undefined_ref'; readonly label: string };

function extractMarkdownLinks(markdown: string): ExtractedMarkdownLink[] {
  const withoutFences = stripFencedCodeBlocks(markdown);
  const refDefs = new Map<string, string>();
  const proseLines: string[] = [];
  const refDefPattern =
    /^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>\r\n]+)>|(\S+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;

  for (const line of withoutFences.split(/\r?\n/)) {
    const defMatch = refDefPattern.exec(line);
    if (defMatch) {
      const label = normalizeRefLabel(defMatch[1]!);
      const target = (defMatch[2] ?? defMatch[3]!).trim();
      if (!refDefs.has(label)) refDefs.set(label, target);
      proseLines.push('');
    } else {
      proseLines.push(line);
    }
  }

  const prose = stripInlineCodeSpans(proseLines.join('\n'));
  const results: ExtractedMarkdownLink[] = [];
  const checkedDefLabels = new Set<string>();

  const inlinePattern =
    /!?\[(?:[^\]\\]|\\.)*\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  const afterInline = prose.replace(inlinePattern, (match, bracketed?: string, bare?: string) => {
    const rawTarget = (bracketed ?? bare ?? '').trim();
    if (rawTarget) results.push({ kind: 'target', rawTarget });
    return ' '.repeat(match.length);
  });

  const fullOrCollapsedRefPattern = /!?\[((?:[^\]\\]|\\.)+)\]\[((?:[^\]\\]|\\.)*)\]/g;
  const afterFullRef = afterInline.replace(
    fullOrCollapsedRefPattern,
    (match, text: string, explicitRef: string) => {
      const rawLabel = explicitRef.length > 0 ? explicitRef : text;
      const normalized = normalizeRefLabel(rawLabel);
      const resolved = refDefs.get(normalized);
      if (resolved === undefined) {
        results.push({ kind: 'undefined_ref', label: rawLabel });
      } else {
        checkedDefLabels.add(normalized);
        results.push({ kind: 'target', rawTarget: resolved });
      }
      return ' '.repeat(match.length);
    }
  );

  const shortcutRefPattern = /!?\[((?:[^\]\\]|\\.)+)\]/g;
  for (const match of afterFullRef.matchAll(shortcutRefPattern)) {
    const normalized = normalizeRefLabel(match[1]!);
    const resolved = refDefs.get(normalized);
    if (resolved !== undefined) {
      checkedDefLabels.add(normalized);
      results.push({ kind: 'target', rawTarget: resolved });
    }
  }

  for (const [label, target] of refDefs) {
    if (!checkedDefLabels.has(label)) {
      results.push({ kind: 'target', rawTarget: target });
    }
  }

  return results;
}

function auditPublicMarkdownHygiene(root: string): string[] {
  const files = collectExportedPublicMarkdownFiles(root);
  const ignoredEntries = parseGitattributesExportIgnores(root) ?? [...REQUIRED_EXPORT_IGNORE_ENTRIES];
  const personalPathPattern = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
  const privateRefPattern = /docs\/private/i;
  const violations: string[] = [];

  for (const filePath of files) {
    const rel = path.relative(root, filePath).replaceAll('\\', '/');
    const content = readFileSync(filePath, 'utf8');

    if (privateRefPattern.test(content)) {
      violations.push(`${rel} references docs/private`);
    }
    if (personalPathPattern.test(content)) {
      violations.push(`${rel} contains a developer personal path`);
    }

    for (const item of extractMarkdownLinks(content)) {
      if (item.kind === 'undefined_ref') {
        violations.push(`${rel} has undefined reference link '[${item.label}]'`);
        continue;
      }
      const rawTarget = item.rawTarget;
      if (
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      ) {
        continue;
      }
      const hashIndex = rawTarget.indexOf('#');
      const filePart = hashIndex >= 0 ? rawTarget.slice(0, hashIndex) : rawTarget;
      const anchorPart = hashIndex >= 0 ? rawTarget.slice(hashIndex + 1) : '';
      const targetPath =
        filePart === '' ? filePath : path.resolve(path.dirname(filePath), filePart);
      const relTarget = path.relative(root, targetPath).replaceAll('\\', '/');

      if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
        violations.push(`${rel} links outside archive root via '${rawTarget}'`);
        continue;
      }
      if (isExportIgnoredTarget(root, targetPath, ignoredEntries)) {
        violations.push(`${rel} links to export-ignored path '${relTarget}' via '${rawTarget}'`);
        continue;
      }
      if (!existsSync(targetPath)) {
        violations.push(`${rel} has broken relative link '${rawTarget}'`);
        continue;
      }
      if (anchorPart) {
        const targetSlugs = headingSlugs(readFileSync(targetPath, 'utf8'));
        if (!targetSlugs.has(anchorPart.toLowerCase())) {
          violations.push(`${rel} has broken anchor '#${anchorPart}' in '${rawTarget}'`);
        }
      }
    }
  }

  return violations;
}

describe('public documentation hygiene', () => {
  it('keeps exported public Markdown free of private references, personal paths, and broken or non-exported links', () => {
    const files = collectExportedPublicMarkdownFiles(repoRoot);
    expect(files.map((f) => path.relative(repoRoot, f))).toEqual(
      expect.arrayContaining([
        'README.md',
        'ARCHITECTURE.md',
        'docs/api/README.md',
        'docs/api/runtime.md',
        'docs/api/catalog.md',
        'docs/api/chat.md',
        'docs/api/memory-connections.md'
      ])
    );

    const parsedIgnores = parseGitattributesExportIgnores(repoRoot);
    if (parsedIgnores !== undefined) {
      expect(parsedIgnores).toEqual(expect.arrayContaining([...REQUIRED_EXPORT_IGNORE_ENTRIES]));
    } else {
      for (const excluded of REQUIRED_EXPORT_IGNORE_ENTRIES) {
        expect(
          existsSync(path.join(repoRoot, excluded)),
          `exported archive must omit '${excluded}'`
        ).toBe(false);
      }
    }

    expect(auditPublicMarkdownHygiene(repoRoot)).toEqual([]);
  });

  it('rejects export-ignored inline links, broken reference anchors and undefined refs while allowing valid public links', () => {
    const cleanRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-clean-'));
    temporaryDirectories.push(cleanRoot);
    writeFixtureFile(
      cleanRoot,
      '.gitattributes',
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n'
    );
    writeFixtureFile(cleanRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(cleanRoot, 'docs/api/guide.md', '# Guide\n\n## Valid Section\n');
    writeFixtureFile(
      cleanRoot,
      'README.md',
      [
        '# Clean Docs',
        'See [Guide](docs/api/guide.md#valid-section "Guide"), [Guide Ref][guide], [Guide][], and [guide].',
        'Code span `[ignored](REVIEW.md)` and fenced blocks are skipped:',
        '```md',
        '[ignored](REVIEW.md)',
        '```',
        '~~~md',
        '[ignored][no-such-ref]',
        '~~~',
        '',
        '[guide]: <docs/api/guide.md#valid-section> "Guide"'
      ].join('\n')
    );
    expect(auditPublicMarkdownHygiene(cleanRoot)).toEqual([]);

    const badRoot = mkdtempSync(path.join(os.tmpdir(), 'workbench-docs-bad-'));
    temporaryDirectories.push(badRoot);
    writeFixtureFile(
      badRoot,
      '.gitattributes',
      'docs/private export-ignore\nAGENTS.md export-ignore\nREVIEW.md export-ignore\n.gitattributes export-ignore\n'
    );
    writeFixtureFile(badRoot, 'REVIEW.md', '# Internal Review\n');
    writeFixtureFile(badRoot, 'docs/api/guide.md', '# Guide\n\n## Valid Section\n');
    writeFixtureFile(
      badRoot,
      'README.md',
      [
        '# Broken Docs',
        'Inline non-exported: [Review](REVIEW.md)',
        'Bad reference anchor: [see][bad-ref]',
        'Undefined reference: [missing][no-such-ref]',
        '',
        '[bad-ref]: docs/api/guide.md#missing-anchor'
      ].join('\n')
    );

    const violations = auditPublicMarkdownHygiene(badRoot);
    expect(violations).toEqual(
      expect.arrayContaining([
        "README.md links to export-ignored path 'REVIEW.md' via 'REVIEW.md'",
        "README.md has broken anchor '#missing-anchor' in 'docs/api/guide.md#missing-anchor'",
        "README.md has undefined reference link '[no-such-ref]'"
      ])
    );
    expect(violations).toHaveLength(3);
  });
});

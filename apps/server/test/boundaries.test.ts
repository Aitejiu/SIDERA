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

function headingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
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

describe('public documentation hygiene', () => {
  it('keeps exported public Markdown free of private references, personal paths, and broken relative links', () => {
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

    const personalPathPattern = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');
    const privateRefPattern = /docs\/private/i;
    const linkPattern = /\[[^\]]+\]\(([^)]+)\)/g;

    for (const filePath of files) {
      const rel = path.relative(repoRoot, filePath);
      const content = readFileSync(filePath, 'utf8');

      expect(content, `${rel} must not reference docs/private`).not.toMatch(privateRefPattern);
      expect(content, `${rel} must not contain developer personal paths`).not.toMatch(
        personalPathPattern
      );

      for (const match of content.matchAll(linkPattern)) {
        const rawTarget = match[1]!.trim();
        if (
          rawTarget.startsWith('http://') ||
          rawTarget.startsWith('https://') ||
          rawTarget.startsWith('mailto:')
        ) {
          continue;
        }
        const [filePart, anchorPart] = rawTarget.split('#', 2);
        const targetPath =
          filePart === '' ? filePath : path.resolve(path.dirname(filePath), filePart!);
        expect(existsSync(targetPath), `${rel} has broken relative link '${rawTarget}'`).toBe(true);
        if (anchorPart) {
          const targetSlugs = headingSlugs(readFileSync(targetPath, 'utf8'));
          expect(
            targetSlugs.has(anchorPart.toLowerCase()),
            `${rel} has broken anchor '#${anchorPart}' in '${rawTarget}'`
          ).toBe(true);
        }
      }
    }
  });
});

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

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

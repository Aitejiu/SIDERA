#!/usr/bin/env node
/**
 * Module import-boundary check for SIDERA.
 *
 * It enforces the dependency direction documented in ARCHITECTURE.md and the
 * single-repository package-scope rule. The check is intentionally source-based:
 * it must work without a build.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const root = path.resolve(
  process.argv[2] ? path.resolve(process.argv[2]) : fileURLToPath(new URL('..', import.meta.url))
);
const problems = [];
const notes = [];

const WORKSPACE_GLOB_PARENTS = ['packages', 'apps'];
const RELATIVE_IMPORT = /^\.{1,2}\//;
const SIDERA_SCOPE = '@sidera/';
// Split so a residual scan can prove the active tree never imports this scope.
const RETIRED_SCOPE = `@${'workbench'}/`;
const PERSONAL_PATH_PATTERN = new RegExp(`/${'Users'}/${'aitejiu'}`, 'i');

const packageDirs = WORKSPACE_GLOB_PARENTS.flatMap((parent) => {
  const parentDir = path.join(root, parent);
  if (!existsSync(parentDir)) return [];
  return readdirSync(parentDir)
    .filter((entry) => lstatSync(path.join(parentDir, entry)).isDirectory())
    .map((entry) => path.join(parentDir, entry));
});

const modules = new Map();
for (const dir of packageDirs) {
  const packageJsonPath = path.join(dir, 'package.json');
  if (!existsSync(packageJsonPath)) continue;
  const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  const relativeDir = path.relative(root, dir);
  const moduleName = relativeDir.startsWith('packages/')
    ? relativeDir.slice('packages/'.length)
    : `app:${relativeDir.slice('apps/'.length)}`;
  modules.set(moduleName, {
    dir,
    packageName: manifest.name,
    sourceDir: path.join(dir, 'src'),
    manifest
  });
}

const byPackageName = new Map();
for (const [moduleName, info] of modules) {
  if (info.packageName) byPackageName.set(info.packageName, moduleName);
}

const ALLOWED_DEPENDENCIES = new Map([
  ['runtime', new Set()],
  ['catalog', new Set(['runtime'])],
  ['chat', new Set(['runtime', 'catalog'])],
  ['server', new Set(['runtime', 'catalog', 'chat'])],
  ['app:web', new Set()]
]);

const WEB_FORBIDDEN_EXTERNALS = [
  'fastify',
  'better-sqlite3',
  'opencode',
  '@opencode/',
  '@botiverse/oar',
  'node:'
];

const PUBLIC_GRAPH_FORBIDDEN = [
  'better-sqlite3',
  'fastify',
  '@opencode/',
  'opencode'
];

function fail(message) {
  problems.push(message);
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function sourceFiles(dir) {
  if (!existsSync(dir)) return [];
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...sourceFiles(fullPath));
    } else if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name)) {
      result.push(fullPath);
    }
  }
  return result;
}

function importsOf(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const source = ts.createSourceFile(
    filePath,
    text,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const specifiers = [];
  const collect = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0])) {
      const expression = node.expression;
      const isDynamicImport = expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expression) && expression.text === 'require';
      if (isDynamicImport || isRequire) specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  return { text, specifiers };
}

function moduleForPath(filePath) {
  const relative = path.relative(root, filePath);
  const [parent, name] = relative.split(path.sep);
  if (parent === 'packages') return name;
  if (parent === 'apps') return `app:${name}`;
  return null;
}

function isFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveRelative(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const extension = path.extname(base);
  const scriptAliases = new Map([
    ['.js', ['.ts', '.tsx']],
    ['.jsx', ['.tsx']],
    ['.mjs', ['.mts']],
    ['.cjs', ['.cts']]
  ]);

  const candidates = [];
  if (isFile(base)) candidates.push(base);

  if (scriptAliases.has(extension)) {
    const stem = base.slice(0, -extension.length);
    for (const alias of scriptAliases.get(extension)) candidates.push(`${stem}${alias}`);
  } else if (extension === '') {
    for (const alias of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(`${base}${alias}`);
  }

  for (const alias of ['.ts', '.tsx', '.mts', '.cts']) {
    candidates.push(path.join(base, `index${alias}`));
  }

  return candidates.find((candidate) => isFile(candidate)) ?? null;
}

function display(filePath) {
  return toPosix(path.relative(root, filePath));
}

function checkManifests() {
  const manifests = [path.join(root, 'package.json')];
  for (const info of modules.values()) manifests.push(path.join(info.dir, 'package.json'));
  for (const manifestPath of manifests) {
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.name === 'string' && manifest.name.startsWith(RETIRED_SCOPE)) {
      fail(`${display(manifestPath)}: package name '${manifest.name}' still uses the retired package scope.`);
    }
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        const value = String(version);
        if (/^(?:file|link|portal):/.test(value)) {
          fail(`${display(manifestPath)}: ${section}.${name} uses a cross-repository '${value}' dependency.`);
        }
        if (name.startsWith(RETIRED_SCOPE) || value.includes(RETIRED_SCOPE)) {
          fail(`${display(manifestPath)}: ${section}.${name} still uses the retired package scope.`);
        }
      }
    }
  }
}

function checkSymlinks(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = realpathSync(fullPath);
      if (!target.startsWith(`${root}${path.sep}`)) {
        fail(`${display(fullPath)} is a symlink outside this repository (${target}).`);
      }
      continue;
    }
    if (entry.isDirectory()) checkSymlinks(fullPath);
  }
}

function checkModuleFiles() {
  for (const [moduleName, info] of modules) {
    if (!existsSync(info.sourceDir)) continue;
    for (const filePath of sourceFiles(info.sourceDir)) {
      const { text, specifiers } = importsOf(filePath);
      for (const specifier of specifiers) {
        checkSpecifier(moduleName, filePath, specifier);
      }
      if (PERSONAL_PATH_PATTERN.test(text)) {
        fail(`${display(filePath)} contains a developer personal absolute path.`);
      }
      if (moduleName === 'app:web') {
        for (const forbidden of WEB_FORBIDDEN_EXTERNALS) {
          if (text.includes(`'${forbidden}`) || text.includes(`"${forbidden}`)) {
            fail(`${display(filePath)} may not reference backend/vendor '${forbidden}' from the web app.`);
          }
        }
      }
    }
  }
}

function checkSpecifier(moduleName, filePath, specifier) {
  if (specifier.startsWith('file:')) {
    fail(`${display(filePath)} imports a file: dependency '${specifier}'.`);
    return;
  }
  if (specifier.startsWith('/')) {
    fail(`${display(filePath)} imports an absolute path '${specifier}'.`);
    return;
  }
  if (specifier.startsWith(RETIRED_SCOPE)) {
    fail(`${display(filePath)} imports the retired package scope '${specifier}'.`);
    return;
  }

  let targetModule = null;
  if (specifier.startsWith(SIDERA_SCOPE)) {
    const packageName = specifier.split('/').slice(0, 2).join('/');
    targetModule = byPackageName.get(packageName) ?? null;
    if (!targetModule) {
      fail(`${display(filePath)} imports unknown workspace package '${specifier}'.`);
      return;
    }
    if (specifier !== packageName) {
      fail(`${display(filePath)} deep-imports '${specifier}'; only public package entries are allowed.`);
    }
  } else if (RELATIVE_IMPORT.test(specifier)) {
    const resolved = resolveRelative(filePath, specifier);
    if (resolved === null) return;
    if (!resolved.startsWith(`${root}${path.sep}`)) {
      fail(`${display(filePath)} imports outside the repository '${specifier}'.`);
      return;
    }
    targetModule = moduleForPath(resolved);
  }

  if (!targetModule) return;
  if (targetModule === moduleName) return;

  if (moduleName === 'app:web') {
    fail(`${display(filePath)} imports backend module '${targetModule}' from the web app.`);
    return;
  }
  if (targetModule.startsWith('app:')) {
    fail(`${display(filePath)} (${moduleName}) imports product entry '${targetModule}'.`);
    return;
  }
  const allowed = ALLOWED_DEPENDENCIES.get(moduleName);
  if (allowed && !allowed.has(targetModule)) {
    fail(`${display(filePath)}: module '${moduleName}' may not depend on '${targetModule}'.`);
  }
}

function publicGraphSpecifiers(moduleName) {
  const info = modules.get(moduleName);
  if (!info) return [];
  const entry = path.join(info.sourceDir, 'index.ts');
  const seen = new Set();
  const result = [];
  const visit = (filePath) => {
    if (seen.has(filePath) || !existsSync(filePath)) return;
    seen.add(filePath);
    const { specifiers } = importsOf(filePath);
    for (const specifier of specifiers) {
      result.push({ filePath, specifier });
      if (RELATIVE_IMPORT.test(specifier)) {
        const resolved = resolveRelative(filePath, specifier);
        if (resolved === null) {
          fail(`${display(filePath)}: public ${moduleName} entry graph cannot resolve '${specifier}'.`);
          continue;
        }
        visit(resolved);
      }
    }
  };
  visit(entry);
  return result;
}

function checkPublicGraphs() {
  for (const moduleName of ['runtime', 'catalog']) {
    for (const { filePath, specifier } of publicGraphSpecifiers(moduleName)) {
      for (const forbidden of PUBLIC_GRAPH_FORBIDDEN) {
        const matches = forbidden.endsWith('/') ? specifier.startsWith(forbidden) : specifier === forbidden;
        if (matches) {
          fail(`${display(filePath)}: public ${moduleName} entry graph may not import '${specifier}' (side-effect boundary).`);
        }
      }
    }
  }
}

function checkArchitectureDocs() {
  for (const [moduleName, info] of modules) {
    const doc = path.join(info.dir, 'ARCHITECTURE.md');
    if (!existsSync(doc)) fail(`${moduleName}: missing ${display(doc)}.`);
  }
}

checkManifests();
checkSymlinks(path.join(root, 'packages'));
checkSymlinks(path.join(root, 'apps'));
checkSymlinks(path.join(root, 'scripts'));
checkModuleFiles();
checkPublicGraphs();
checkArchitectureDocs();

notes.push(`checked ${modules.size} workspaces and ${[...modules.values()].reduce((sum, info) => sum + sourceFiles(info.sourceDir).length, 0)} source files`);

if (problems.length > 0) {
  console.error('Boundary check failed:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(`Boundary check passed (${notes.join('; ')}).`);

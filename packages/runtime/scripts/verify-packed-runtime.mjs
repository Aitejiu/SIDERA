#!/usr/bin/env node
/**
 * Reproducible offline package-external verification for @workbench/runtime (OAR-3).
 *
 * Builds the fixed source after cleaning stale dist artifacts, packs
 * @workbench/runtime and its locked transitive dependency closure from the
 * repo's node_modules, installs 100% offline into a temporary consumer outside
 * the repo (empty npmrc, empty cache, --omit=optional, zero network), verifies
 * strict NodeNext ESM/TypeScript consumption, and executes package-external
 * journeys (discovery, registration + version floor, nativeStatus/planLogin/models,
 * prepare/createSession/getPreparationResources with role MCP + serveMcpTools skills,
 * executions.start/events/observe/summarizeUsage/interrupt/close, macOS observer,
 * and fail-closed authorization).
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(runtimeRoot, '..', '..');
const fixtureRoot = path.join(runtimeRoot, 'test', 'packed-runtime');
const outIndex = process.argv.indexOf('--out');
const outDir = outIndex >= 0
  ? path.resolve(repoRoot, process.argv[outIndex + 1])
  : path.join(repoRoot, 'docs/private/evidence/oar-3/packed-runtime-run');
const work = mkdtempSync(path.join(tmpdir(), 'workbench-oar3-pack-'));
const artifacts = path.join(work, 'artifacts');
const consumer = path.join(work, 'consumer');
const isolatedHome = path.join(work, 'home');
const isolatedTmp = path.join(work, 'tmp');
const npmrc = path.join(work, 'npmrc');
const npmrcGlobal = path.join(work, 'npmrc-global');
const npmCache = path.join(work, 'npm-cache');
const npmLogs = path.join(work, 'npm-logs');
const npmPrefix = path.join(work, 'npm-prefix');
for (const directory of [
  artifacts,
  consumer,
  isolatedHome,
  isolatedTmp,
  npmCache,
  npmLogs,
  npmPrefix
]) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}
writeFileSync(npmrc, '', { mode: 0o600 });
writeFileSync(npmrcGlobal, '', { mode: 0o600 });

const inheritedKeys = [
  'PATH',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'SHELL',
  'USER',
  'LOGNAME',
  'DEVELOPER_DIR',
  'SDKROOT',
  'MACOSX_DEPLOYMENT_TARGET',
  'CC',
  'CXX',
  'ARCHFLAGS'
];
const controlledEnv = {};
for (const key of inheritedKeys) {
  const value = process.env[key];
  if (value !== undefined) controlledEnv[key] = value;
}
Object.assign(controlledEnv, {
  HOME: isolatedHome,
  TMPDIR: isolatedTmp,
  NODE_OPTIONS: '',
  NODE_PATH: '',
  npm_config_userconfig: npmrc,
  npm_config_globalconfig: npmrcGlobal,
  npm_config_cache: npmCache,
  npm_config_logs_dir: npmLogs,
  npm_config_prefix: npmPrefix,
  npm_config_offline: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
  npm_config_yes: 'true'
});

const result = {
  schema: 'workbench.runtime-package/oar-3/verification/3',
  target: null,
  trackedTreeClean: null,
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  outDir: null,
  isolation: {
    home: isolatedHome,
    tmp: isolatedTmp,
    npmCache,
    npmUserConfig: npmrc,
    npmGlobalConfig: npmrcGlobal,
    nodeOptions: 'cleared',
    nodePath: 'cleared',
    network: 'offline-local-tarballs-only'
  },
  commands: [],
  build: null,
  pack: null,
  toolchain: [],
  install: null,
  esm: null,
  strictTypeScript: null,
  host: null,
  error: null
};

function inRepo(value) {
  const root = realpathSync(repoRoot);
  const resolved = realpathSync(value);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function prepareOutDir() {
  mkdirSync(path.dirname(outDir), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(outDir, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      return {
        ok: false,
        error: `--out path already exists; use a new path: ${outDir}`
      };
    }
    throw error;
  }
  result.outDir = path.relative(repoRoot, outDir);
  return { ok: true };
}

function run(command, args, cwd, env = controlledEnv) {
  const started = Date.now();
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024
    });
    result.commands.push({
      command: [command, ...args].join(' '),
      cwd,
      exit: 0,
      durationMs: Date.now() - started,
      stdout: stdout.trim().slice(0, 20000)
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const stdout = String(error.stdout ?? '');
    const stderr = String(error.stderr ?? '');
    result.commands.push({
      command: [command, ...args].join(' '),
      cwd,
      exit: typeof error.status === 'number' ? error.status : 1,
      durationMs: Date.now() - started,
      stdout: stdout.trim().slice(0, 20000),
      stderr: stderr.trim().slice(0, 20000)
    });
    return {
      status: typeof error.status === 'number' ? error.status : 1,
      stdout,
      stderr,
      error
    };
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function copyFixture(name) {
  const target = path.join(consumer, name);
  cpSync(path.join(fixtureRoot, name), target);
  execFileSync('chmod', ['755', target], { env: controlledEnv });
  return target;
}

function resolvePackageDir(name, fromDir) {
  let current = fromDir;
  for (;;) {
    const candidate = path.join(current, 'node_modules', ...name.split('/'));
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function collectTransitivePackages(seedNames) {
  const byName = new Map();
  const visited = new Set();
  const walk = (name, fromDir) => {
    const dir = resolvePackageDir(name, fromDir);
    if (dir === null) {
      throw new Error(`Unable to locate locked dependency '${name}' in node_modules from ${fromDir}`);
    }
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const key = `${manifest.name}@${manifest.version}`;
    if (visited.has(key)) return;
    visited.add(key);
    if (!byName.has(manifest.name)) {
      byName.set(manifest.name, {
        name: manifest.name,
        version: manifest.version,
        source: dir
      });
    }
    for (const depName of Object.keys(manifest.dependencies ?? {})) {
      walk(depName, dir);
    }
    for (const peerName of Object.keys(manifest.peerDependencies ?? {})) {
      if (manifest.peerDependenciesMeta?.[peerName]?.optional === true) continue;
      if (resolvePackageDir(peerName, dir) !== null) {
        walk(peerName, dir);
      }
    }
  };
  for (const seed of seedNames) {
    walk(seed, runtimeRoot);
  }
  return [...byName.values()];
}

async function packLocalPackageAsync(pkg) {
  const { stdout } = await execFileAsync(
    'npm',
    [
      'pack',
      pkg.source,
      '--offline',
      '--json',
      '--ignore-scripts',
      '--pack-destination',
      artifacts
    ],
    {
      cwd: runtimeRoot,
      env: controlledEnv,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024
    }
  );
  const info = JSON.parse(stdout)[0];
  const tarball = path.join(artifacts, info.filename);
  result.toolchain.push({
    name: pkg.name,
    version: info.version,
    filename: info.filename,
    bytes: info.size,
    sha256: sha256File(tarball),
    source: path.relative(repoRoot, pkg.source)
  });
  return { name: pkg.name, version: info.version, tarball };
}

async function packLocalPackages(pkgs, concurrency = 12) {
  const packed = new Array(pkgs.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, pkgs.length) }, async () => {
    for (;;) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= pkgs.length) return;
      packed[idx] = await packLocalPackageAsync(pkgs[idx]);
    }
  });
  await Promise.all(workers);
  return packed;
}

const preflight = prepareOutDir();
if (!preflight.ok) {
  console.error(preflight.error);
  rmSync(work, { recursive: true, force: true });
  process.exit(1);
}

try {
  result.target = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8'
  }).trim();
  const status = execFileSync('git', ['status', '--short'], {
    cwd: repoRoot,
    encoding: 'utf8'
  }).trim();
  result.trackedTreeClean = status === '';
  result.consumerOutsideRepo = !inRepo(consumer);
  if (!result.consumerOutsideRepo) throw new Error('consumer is inside the repository');

  const build = run('npm', ['run', 'build'], runtimeRoot);
  result.build = {
    exit: build.status,
    log: build.stdout.trim().slice(-2000),
    stderr: build.stderr.trim().slice(-2000)
  };
  if (build.status !== 0) throw new Error('runtime build failed');

  const builtEntry = await import(pathToFileURL(path.join(runtimeRoot, 'dist', 'index.js')).href);
  const expectedMigrations = builtEntry.runtimeMigrations.length;
  const expectedSchemaVersion = builtEntry.RUNTIME_SCHEMA_VERSION;

  const packed = run('npm', [
    'pack',
    '--offline',
    '--ignore-scripts',
    '--pack-destination',
    artifacts,
    '--json'
  ], runtimeRoot);
  if (packed.status !== 0) throw new Error('npm pack failed');
  const packInfo = JSON.parse(packed.stdout)[0];
  const tarball = path.join(artifacts, packInfo.filename);
  const evidenceTarball = path.join(outDir, packInfo.filename);
  cpSync(tarball, evidenceTarball);
  const packedPaths = new Set(packInfo.files.map((entry) => entry.path));
  const legacyDeletedAbsent =
    !packedPaths.has('dist/mcp-stdio-launcher.js') &&
    !packedPaths.has('dist/native-service.js') &&
    !packedPaths.has('dist/process.js');
  const observerIncluded = packedPaths.has('dist/macos-process-observer');
  result.pack = {
    id: packInfo.id,
    filename: packInfo.filename,
    entries: packInfo.files.length,
    bytes: packInfo.size,
    sha256: sha256File(tarball),
    evidencePath: path.relative(repoRoot, evidenceTarball),
    observerIncluded,
    legacyDeletedAbsent
  };
  if (process.platform === 'darwin' && !observerIncluded) {
    throw new Error('dist/macos-process-observer missing from packed runtime tarball on darwin');
  }
  if (!legacyDeletedAbsent) {
    throw new Error('stale pre-OAR-2 legacy dist artifact found in packed runtime tarball');
  }

  // Recursively collect and pack @botiverse/oar@0.143.0 + yaml@2.9.1 + all transitive
  // runtime dependencies + strict TypeScript consumer toolchain from locked node_modules.
  const runtimePkgJson = JSON.parse(readFileSync(path.join(runtimeRoot, 'package.json'), 'utf8'));
  const seedPackages = [
    ...Object.keys(runtimePkgJson.dependencies ?? {}),
    'typescript',
    '@types/node',
    'undici-types'
  ];
  const localDeps = collectTransitivePackages(seedPackages);
  const packedDeps = await packLocalPackages(localDeps);

  const overrides = {};
  for (const dep of packedDeps) {
    overrides[dep.name] = `file:${dep.tarball}`;
  }
  const depByName = new Map(packedDeps.map((dep) => [dep.name, dep]));

  writeFileSync(
    path.join(consumer, 'package.json'),
    `${JSON.stringify(
      {
        name: 'oar3-package-consumer',
        private: true,
        type: 'module',
        dependencies: {
          '@workbench/runtime': `file:${tarball}`,
          '@botiverse/oar': `file:${depByName.get('@botiverse/oar').tarball}`,
          yaml: `file:${depByName.get('yaml').tarball}`
        },
        devDependencies: {
          typescript: `file:${depByName.get('typescript').tarball}`,
          '@types/node': `file:${depByName.get('@types/node').tarball}`,
          'undici-types': `file:${depByName.get('undici-types').tarball}`
        },
        overrides
      },
      null,
      2
    )}\n`
  );

  const install = run('npm', [
    'install',
    '--offline',
    '--omit=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock'
  ], consumer);
  const runtimeLink = path.join(consumer, 'node_modules', '@workbench', 'runtime');
  const installed = existsSync(runtimeLink);
  const workspaceLink = installed && lstatSync(runtimeLink).isSymbolicLink();
  const installedPackage = installed
    ? JSON.parse(readFileSync(path.join(runtimeLink, 'package.json'), 'utf8'))
    : null;
  const topLevelTool = (name) => {
    const manifest = path.join(consumer, 'node_modules', ...name.split('/'), 'package.json');
    return existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : null;
  };
  result.install = {
    exit: install.status,
    installed,
    workspaceLink,
    packageJson: installedPackage?.name ?? null,
    runtimeDependencies: installedPackage?.dependencies ?? null,
    resolved: {
      '@botiverse/oar': topLevelTool('@botiverse/oar')?.version ?? null,
      yaml: topLevelTool('yaml')?.version ?? null,
      typescript: topLevelTool('typescript')?.version ?? null,
      '@types/node': topLevelTool('@types/node')?.version ?? null,
      'undici-types': topLevelTool('undici-types')?.version ?? null
    },
    packedDependencyCount: packedDeps.length,
    log: install.stdout.trim().slice(-2000),
    stderr: install.stderr.trim().slice(-2000)
  };
  if (install.status !== 0 || !installed || workspaceLink) {
    throw new Error('offline tarball install failed or used a workspace link');
  }
  if (
    result.install.resolved['@botiverse/oar'] !== '0.143.0' ||
    result.install.resolved.yaml !== '2.9.1'
  ) {
    throw new Error('runtime dependency resolution did not match locked @botiverse/oar@0.143.0 and yaml@2.9.1');
  }

  for (const name of [
    'consumer.mts',
    'fixture-host.mjs',
    'fixture-codex.mjs',
    'fixture-claude.mjs',
    'fixture-pi.mjs',
    'fixture-mcp.mjs'
  ]) {
    copyFixture(name);
  }
  const esm = run(process.execPath, ['consumer.mts'], consumer);
  result.esm = {
    exit: esm.status,
    stdout: esm.stdout.trim(),
    stderr: esm.stderr.trim()
  };
  if (esm.status !== 0) throw new Error('installed ESM consumer failed');
  let parsedEsm;
  try {
    parsedEsm = JSON.parse(esm.stdout.trim().split('\n').at(-1));
  } catch {
    throw new Error('ESM consumer did not print JSON');
  }
  const expectedEntry = pathToFileURL(path.join(realpathSync(runtimeLink), 'dist', 'index.js')).href;
  if (
    parsedEsm.version !== 'workbench.v1' ||
    parsedEsm.migrations !== expectedMigrations ||
    parsedEsm.schemaVersion !== expectedSchemaVersion
  ) {
    throw new Error(
      `ESM consumer contract/migration mismatch (got migrations=${parsedEsm.migrations}, expected=${expectedMigrations})`
    );
  }
  if (parsedEsm.entry !== expectedEntry || parsedEsm.entry.startsWith(pathToFileURL(repoRoot).href)) {
    throw new Error('ESM entry did not resolve to the installed package file');
  }

  const tsc = path.join(consumer, 'node_modules', '.bin', 'tsc');
  const typecheck = run(tsc, [
    '--noEmit',
    '--strict',
    '--module', 'NodeNext',
    '--moduleResolution', 'NodeNext',
    '--target', 'ES2022',
    '--skipLibCheck', 'false',
    '--types', 'node',
    'consumer.mts'
  ], consumer);
  result.strictTypeScript = {
    exit: typecheck.status,
    stdout: typecheck.stdout.trim(),
    stderr: typecheck.stderr.trim()
  };
  if (typecheck.status !== 0) throw new Error('strict NodeNext TypeScript failed');

  // Install locked optional Pi SDK packages offline into the same consumer so
  // fixture-host.mjs executes a real Pi RPC status journey with isolated TMPDIR checks
  // after core --omit=optional ESM + strict TypeScript consumption has already passed.
  const piSeedPackages = ['@earendil-works/pi-coding-agent', '@earendil-works/pi-ai'];
  const allWithPiDeps = collectTransitivePackages([...seedPackages, ...piSeedPackages]);
  const extraPiDeps = allWithPiDeps.filter((pkg) => !depByName.has(pkg.name));
  const packedPiDeps = await packLocalPackages(extraPiDeps);
  for (const dep of packedPiDeps) {
    depByName.set(dep.name, dep);
    overrides[dep.name] = `file:${dep.tarball}`;
  }
  writeFileSync(
    path.join(consumer, 'package.json'),
    `${JSON.stringify(
      {
        name: 'oar3-package-consumer',
        private: true,
        type: 'module',
        dependencies: {
          '@workbench/runtime': `file:${tarball}`,
          '@botiverse/oar': `file:${depByName.get('@botiverse/oar').tarball}`,
          yaml: `file:${depByName.get('yaml').tarball}`,
          '@earendil-works/pi-coding-agent': `file:${depByName.get('@earendil-works/pi-coding-agent').tarball}`,
          '@earendil-works/pi-ai': `file:${depByName.get('@earendil-works/pi-ai').tarball}`
        },
        devDependencies: {
          typescript: `file:${depByName.get('typescript').tarball}`,
          '@types/node': `file:${depByName.get('@types/node').tarball}`,
          'undici-types': `file:${depByName.get('undici-types').tarball}`
        },
        overrides
      },
      null,
      2
    )}\n`
  );
  const piInstall = run('npm', [
    'install',
    '--offline',
    '--omit=optional',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock'
  ], consumer);
  const piSdkLink = path.join(consumer, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const piAiLink = path.join(consumer, 'node_modules', '@earendil-works', 'pi-ai');
  const piInstalled = existsSync(piSdkLink) && existsSync(piAiLink);
  const piWorkspaceLink =
    (existsSync(piSdkLink) && lstatSync(piSdkLink).isSymbolicLink()) ||
    (existsSync(piAiLink) && lstatSync(piAiLink).isSymbolicLink()) ||
    lstatSync(runtimeLink).isSymbolicLink();
  result.piOptionalInstall = {
    exit: piInstall.status,
    installed: piInstalled,
    workspaceLink: piWorkspaceLink,
    extraPackedDependencyCount: packedPiDeps.length,
    resolved: {
      '@earendil-works/pi-coding-agent': topLevelTool('@earendil-works/pi-coding-agent')?.version ?? null,
      '@earendil-works/pi-ai': topLevelTool('@earendil-works/pi-ai')?.version ?? null
    }
  };
  if (piInstall.status !== 0 || !piInstalled || piWorkspaceLink) {
    throw new Error('offline optional Pi SDK tarball install failed or used a workspace link');
  }

  const hostRoot = path.join(work, 'host');
  const host = run(process.execPath, [
    'fixture-host.mjs',
    '--root', hostRoot,
    '--codex', path.join(consumer, 'fixture-codex.mjs'),
    '--claude', path.join(consumer, 'fixture-claude.mjs'),
    '--pi', path.join(consumer, 'fixture-pi.mjs'),
    '--mcp', path.join(consumer, 'fixture-mcp.mjs')
  ], consumer);
  result.host = {
    exit: host.status,
    stdout: host.stdout.trim().slice(0, 20000),
    stderr: host.stderr.trim().slice(0, 4000)
  };
  if (host.status !== 0) throw new Error('package host journeys failed');
  result.host.result = JSON.parse(host.stdout.trim().split('\n').at(-1));
  if (
    JSON.stringify(result.host.result?.piStatusJourney?.visionInput) !== JSON.stringify(['text', 'image']) ||
    JSON.stringify(result.host.result?.piStatusJourney?.textInput) !== JSON.stringify(['text']) ||
    result.host.result?.piStatusJourney?.unknownInputOmitted !== true
  ) {
    throw new Error(
      `Expected packed Pi status journey modalities to pass, got: ${JSON.stringify(result.host.result?.piStatusJourney)}`
    );
  }
  if (
    !Array.isArray(result.host.result?.tempCleanup?.tempEntriesAfterClose) ||
    result.host.result.tempCleanup.tempEntriesAfterClose.length !== 0
  ) {
    throw new Error(
      `Expected empty tempEntriesAfterClose after runtime.close(), got: ${JSON.stringify(result.host.result?.tempCleanup)}`
    );
  }
  result.result = 'PASS';
} catch (error) {
  result.result = 'FAIL';
  result.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  process.exitCode = 1;
} finally {
  const evidence = path.join(outDir, 'verification.json');
  writeFileSync(evidence, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({
    result: result.result,
    target: result.target,
    trackedTreeClean: result.trackedTreeClean,
    evidence,
    outDir: result.outDir,
    isolated: result.isolation,
    pack: result.pack && {
      sha256: result.pack.sha256,
      entries: result.pack.entries,
      observerIncluded: result.pack.observerIncluded,
      legacyDeletedAbsent: result.pack.legacyDeletedAbsent
    },
    install: result.install && {
      exit: result.install.exit,
      installed: result.install.installed,
      workspaceLink: result.install.workspaceLink,
      packedDependencyCount: result.install.packedDependencyCount,
      resolved: result.install.resolved
    },
    esm: result.esm && { exit: result.esm.exit, entry: result.esm.entry },
    strictTypeScript: result.strictTypeScript && { exit: result.strictTypeScript.exit },
    host: result.host && { exit: result.host.exit }
  }));
  rmSync(work, { recursive: true, force: true });
}

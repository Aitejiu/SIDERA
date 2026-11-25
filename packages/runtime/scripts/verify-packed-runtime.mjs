#!/usr/bin/env node
/**
 * Reproducible Mac package-external verification for @workbench/runtime.
 *
 * It builds the current fixed source, packs it, installs the tarball into a
 * fresh consumer outside the repo, runs a strict ESM/TS consumer, then executes
 * synthetic OpenCode/Codex protocols and the packaged MCP launcher through the
 * public root API. No repo source, workspace symlink, Chat/Catalog/Web or real
 * Native/account is used by the consumer.
 *
 * The consumer is exercised with an allowlisted environment, empty npm configs
 * and a fresh offline npm cache. The only packages installed are the freshly
 * packed Runtime tarball and locked test-tool tarballs packed from the repo's
 * installed node_modules; no registry or personal npm cache is used.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(runtimeRoot, '..', '..');
const fixtureRoot = path.join(runtimeRoot, 'test', 'packed-runtime');
const outIndex = process.argv.indexOf('--out');
const outDir = outIndex >= 0
  ? path.resolve(repoRoot, process.argv[outIndex + 1])
  : path.join(repoRoot, 'docs/private/evidence/runtime-package/s1-mac/run');
const work = mkdtempSync(path.join(tmpdir(), 'workbench-s1-pack-'));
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
  schema: 'workbench.runtime-package/s1-mac/verification/2',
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
    // Atomic exclusive claim: two verifiers cannot both own the same run.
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

function packLocalPackage(name, source, expectedVersion) {
  const manifestPath = path.join(source, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== name || manifest.version !== expectedVersion) {
    throw new Error(`local toolchain mismatch for ${name}: ${manifest.name}@${manifest.version}`);
  }
  const packed = run('npm', [
    'pack',
    source,
    '--json',
    '--ignore-scripts',
    '--pack-destination',
    artifacts
  ], runtimeRoot);
  if (packed.status !== 0) throw new Error(`npm pack ${name} failed`);
  const info = JSON.parse(packed.stdout)[0];
  const tarball = path.join(artifacts, info.filename);
  const entry = {
    name,
    version: info.version,
    filename: info.filename,
    bytes: info.size,
    sha256: sha256File(tarball),
    source: path.relative(repoRoot, source)
  };
  result.toolchain.push(entry);
  return tarball;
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
  result.pack = {
    id: packInfo.id,
    filename: packInfo.filename,
    entries: packInfo.files.length,
    bytes: packInfo.size,
    sha256: sha256File(tarball),
    evidencePath: path.relative(repoRoot, evidenceTarball),
    observerIncluded: packInfo.files.some((entry) => entry.path === 'dist/macos-process-observer'),
    launcherIncluded: packInfo.files.some((entry) => entry.path === 'dist/mcp-stdio-launcher.js')
  };

  const toolchain = [
    ['yaml', path.join(repoRoot, 'node_modules', 'yaml'), '2.9.1'],
    ['typescript', path.join(repoRoot, 'node_modules', 'typescript'), '5.9.3'],
    ['@types/node', path.join(repoRoot, 'node_modules', '@types', 'node'), '24.19.2'],
    ['undici-types', path.join(repoRoot, 'node_modules', 'undici-types'), '7.24.6']
  ].map(([name, source, version]) => packLocalPackage(name, source, version));

  writeFileSync(path.join(consumer, 'package.json'), `${JSON.stringify({
    name: 's1-package-consumer',
    private: true,
    type: 'module',
    dependencies: {
      '@workbench/runtime': `file:${tarball}`
    }
  }, null, 2)}\n`);
  const install = run('npm', [
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    '--no-save',
    tarball,
    ...toolchain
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
      yaml: topLevelTool('yaml')?.version ?? null,
      typescript: topLevelTool('typescript')?.version ?? null,
      '@types/node': topLevelTool('@types/node')?.version ?? null,
      'undici-types': topLevelTool('undici-types')?.version ?? null
    },
    nestedYaml: existsSync(path.join(runtimeLink, 'node_modules', 'yaml')),
    log: install.stdout.trim().slice(-2000),
    stderr: install.stderr.trim().slice(-2000)
  };
  if (install.status !== 0 || !installed || workspaceLink) {
    throw new Error('offline tarball install failed or used a workspace link');
  }
  if (result.install.resolved.yaml !== '2.9.1' || result.install.nestedYaml) {
    throw new Error('runtime dependency resolution did not use the locked yaml tarball');
  }

  for (const name of ['consumer.mts', 'fixture-host.mjs', 'fixture-opencode.mjs', 'fixture-codex.mjs', 'fixture-mcp.mjs']) {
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
  if (parsedEsm.version !== 'workbench.v1' || parsedEsm.migrations !== 11) {
    throw new Error('ESM consumer contract/migration mismatch');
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

  const hostRoot = path.join(work, 'host');
  const host = run(process.execPath, [
    'fixture-host.mjs',
    '--root', hostRoot,
    '--opencode', path.join(consumer, 'fixture-opencode.mjs'),
    '--codex', path.join(consumer, 'fixture-codex.mjs'),
    '--mcp', path.join(consumer, 'fixture-mcp.mjs')
  ], consumer);
  result.host = {
    exit: host.status,
    stdout: host.stdout.trim().slice(0, 20000),
    stderr: host.stderr.trim().slice(0, 4000)
  };
  if (host.status !== 0) throw new Error('package host journeys failed');
  result.host.result = JSON.parse(host.stdout.trim().split('\n').at(-1));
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
    evidence,
    outDir: result.outDir,
    isolated: result.isolation,
    pack: result.pack && { sha256: result.pack.sha256, entries: result.pack.entries },
    install: result.install && {
      exit: result.install.exit,
      installed: result.install.installed,
      workspaceLink: result.install.workspaceLink,
      resolved: result.install.resolved
    },
    esm: result.esm && { exit: result.esm.exit, entry: result.esm.entry },
    strictTypeScript: result.strictTypeScript && { exit: result.strictTypeScript.exit },
    host: result.host && { exit: result.host.exit }
  }));
  rmSync(work, { recursive: true, force: true });
}

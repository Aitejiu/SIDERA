#!/usr/bin/env node
/**
 * Reproducible Mac package-external verification for @workbench/runtime.
 *
 * It builds the current fixed source, packs it, installs the tarball into a
 * fresh consumer outside the repo, runs a strict ESM/TS consumer, then executes
 * synthetic OpenCode/Codex protocols and the packaged MCP launcher through the
 * public root API. No repo source, workspace symlink, Chat/Catalog/Web or real
 * Native/account is used by the consumer.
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
mkdirSync(artifacts, { recursive: true, mode: 0o700 });
mkdirSync(consumer, { recursive: true, mode: 0o700 });
mkdirSync(outDir, { recursive: true, mode: 0o700 });

const result = {
  schema: 'workbench.runtime-package/s1-mac/verification/1',
  target: null,
  platform: process.platform,
  arch: process.arch,
  node: process.version,
  commands: [],
  build: null,
  pack: null,
  install: null,
  esm: null,
  strictTypeScript: null,
  host: null,
  error: null
};

function run(command, args, cwd, env = process.env) {
  const started = Date.now();
  try {
    const stdout = execFileSync(command, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024
    });
    const record = {
      command: [command, ...args].join(' '),
      cwd,
      exit: 0,
      durationMs: Date.now() - started,
      stdout: stdout.trim().slice(0, 20000)
    };
    result.commands.push(record);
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
function cpCopy(source, target) {
  cpSync(source, target);
}
function copyFixture(name) {
  const target = path.join(consumer, name);
  cpSync(path.join(fixtureRoot, name), target);
  execFileSync('chmod', ['755', target]);
  return target;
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
  cpCopy(tarball, evidenceTarball);
  result.pack = {
    id: packInfo.id,
    filename: packInfo.filename,
    entries: packInfo.files.length,
    bytes: packInfo.size,
    sha256: sha256File(tarball),
    evidencePath: path.relative(repoRoot, evidenceTarball),
    observerIncluded: packInfo.files.some((entry) => entry.path === 'dist/macos-process-observer'),
    launcherIncluded: packInfo.files.some((entry) => entry.path === 'dist/mcp-stdio-launcher.js'),
    files: packInfo.files.map((entry) => ({ path: entry.path, mode: entry.mode }))
  };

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
    '--no-package-lock'
  ], consumer);
  const runtimeLink = path.join(consumer, 'node_modules', '@workbench', 'runtime');
  const installed = existsSync(runtimeLink);
  const workspaceLink = installed && lstatSync(runtimeLink).isSymbolicLink();
  result.install = {
    exit: install.status,
    installed,
    workspaceLink,
    packageJson: installed ? JSON.parse(readFileSync(path.join(runtimeLink, 'package.json'), 'utf8')).name : null,
    runtimeDependencies: existsSync(path.join(runtimeLink, 'package.json'))
      ? JSON.parse(readFileSync(path.join(runtimeLink, 'package.json'), 'utf8')).dependencies
      : null,
    log: install.stdout.trim().slice(-2000),
    stderr: install.stderr.trim().slice(-2000)
  };
  if (install.status !== 0 || !installed || workspaceLink) throw new Error('offline tarball install failed or used a workspace link');

  const dev = run('npm', [
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-package-lock',
    '--save-dev',
    'typescript@5.9.3',
    '@types/node@24.19.2'
  ], consumer);
  if (dev.status !== 0) throw new Error('offline TypeScript tool install failed');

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
  const hostJson = JSON.parse(host.stdout.trim().split('\n').at(-1));
  result.host.result = hostJson;
  if (
    hostJson.opencode?.state !== 'succeeded' ||
    hostJson.opencode?.nativePrompts !== 1 ||
    !hostJson.opencode?.childGone ||
    hostJson.opencode?.sentinelStillAlive !== true ||
    typeof hostJson.opencode?.nativeSessionId !== 'string' ||
    hostJson.codex?.state !== 'succeeded' ||
    hostJson.codex?.nativeTurns !== 1 ||
    !hostJson.codex?.childGone ||
    hostJson.codex?.sentinelStillAlive !== true ||
    typeof hostJson.codex?.nativeSessionId !== 'string' ||
    hostJson.mcp?.exit?.code !== 0 ||
    !hostJson.mcp?.childGone ||
    hostJson.discovery?.candidateCount !== 6 ||
    hostJson.discovery?.codexCandidates !== 3 ||
    hostJson.discovery?.executed !== false ||
    hostJson.mcp?.observer?.selfTest?.pass !== true ||
    hostJson.mcp?.observer?.selfObservation?.status !== 'ok' ||
    hostJson.registration?.basenameShared !== true ||
    hostJson.registration?.runtimeIdsDistinct !== true ||
    hostJson.registration?.listed !== 2 ||
    hostJson.security?.denied?.secretReads !== 0 ||
    hostJson.security?.denied?.fixtureState !== false ||
    hostJson.security?.unsupported?.status !== 'rejected' ||
    hostJson.security?.unsupported?.reasonCode !== 'codex_resources_unsupported' ||
    hostJson.security?.unsupported?.codexTurns !== 0
  ) {
    throw new Error('package host invariant failed');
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
    evidence,
    pack: result.pack && { sha256: result.pack.sha256, entries: result.pack.entries },
    install: result.install && { exit: result.install.exit, installed: result.install.installed, workspaceLink: result.install.workspaceLink },
    esm: result.esm && { exit: result.esm.exit, entry: result.esm.entry },
    strictTypeScript: result.strictTypeScript && { exit: result.strictTypeScript.exit },
    host: result.host && { exit: result.host.exit }
  }));
  rmSync(work, { recursive: true, force: true });
}

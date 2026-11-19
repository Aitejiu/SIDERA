#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const runtimeRoot = path.resolve(scriptDir, '..');
const source = path.join(runtimeRoot, 'native', 'macos-process-observer.c');
const dist = path.join(runtimeRoot, 'dist');
const final = path.join(dist, 'macos-process-observer');
const temporary = path.join(dist, `.macos-process-observer.${process.pid}.tmp`);
const cleanOnly = process.argv.includes('--clean');

function removeStale() {
  rmSync(temporary, { force: true });
  rmSync(final, { force: true });
  if (!existsSync(dist)) return;
  for (const name of readdirSync(dist)) {
    if (name.startsWith('.macos-process-observer.') && name.endsWith('.tmp')) {
      rmSync(path.join(dist, name), { force: true });
    }
  }
}

function fail(message) {
  removeStale();
  process.stderr.write(`macos-process-observer: ${message}\n`);
  process.exit(1);
}

removeStale();
if (cleanOnly) {
  process.stdout.write('macos-process-observer: stale artifacts removed\n');
  process.exit(0);
}
if (process.platform !== 'darwin') {
  process.stdout.write(`macos-process-observer: skipped on ${process.platform}\n`);
  process.exit(0);
}
if (!existsSync(source)) fail(`missing source ${source}`);
mkdirSync(dist, { recursive: true });

const sdk = spawnSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' });
if (sdk.error !== undefined || sdk.status !== 0 || typeof sdk.stdout !== 'string' || sdk.stdout.trim() === '') {
  fail(`xcrun --show-sdk-path failed: ${sdk.error?.message ?? sdk.stderr?.trim() ?? `exit ${sdk.status}`}`);
}
const sdkPath = sdk.stdout.trim();
const compiled = spawnSync(
  'xcrun',
  ['clang', '-O2', '-Wall', '-Wextra', '-isysroot', sdkPath, '-o', temporary, source],
  { encoding: 'utf8' }
);
if (compiled.error !== undefined || compiled.status !== 0) {
  const detail = compiled.error?.message ?? compiled.stderr?.trim() ?? `exit ${compiled.status}`;
  fail(`clang failed: ${detail}`);
}
chmodSync(temporary, 0o755);
let selfTestError = 'self-test did not pass';
let selfTestPassed = false;
for (let attempt = 0; attempt < 2 && !selfTestPassed; attempt += 1) {
  const selfTest = spawnSync(temporary, ['--self-test'], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 4 * 1024,
    env: {}
  });
  if (selfTest.error !== undefined || selfTest.status !== 0) {
    selfTestError = selfTest.error?.message ?? selfTest.stderr?.trim() ?? `exit ${selfTest.status}`;
    continue;
  }
  try {
    const parsed = JSON.parse(String(selfTest.stdout ?? '').trim());
    if (parsed?.pass === true) {
      selfTestPassed = true;
    } else {
      selfTestError = 'self-test did not pass';
    }
  } catch {
    selfTestError = 'self-test output was not valid JSON';
  }
}
if (!selfTestPassed) fail(`self-test failed: ${selfTestError}`);
renameSync(temporary, final);
const sha256 = createHash('sha256').update(readFileSync(final)).digest('hex');
process.stdout.write(`macos-process-observer: ${final} sha256=${sha256} self-test=pass\n`);

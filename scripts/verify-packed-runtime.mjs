#!/usr/bin/env node
/**
 * Standalone Tarball (`npm pack`) & External Consumer Verification Gate for `@sidera/runtime`.
 *
 * Verifies "Upward Independence" (ARCHITECTURE.md §1.2):
 * 1. Builds `@sidera/runtime` cleanly (`npm run build`).
 * 2. Packs `@sidera/runtime` into a real `.tgz` tarball via `npm pack`.
 * 3. Validates tarball contents (`package/dist/index.js` and `package/dist/index.d.ts` present, no test/temp leaks) and computes SHA-256.
 * 4. Creates a clean external ESM project in `/tmp/sidera-runtime-pack-verify-*` OUTSIDE the monorepo,
 *    extracts the packed `@sidera/runtime` into its `node_modules/@sidera/runtime` alongside runtime dependencies,
 *    and executes an external consumer smoke script against the public `@sidera/runtime` package entrypoint.
 * 5. Cleans up the temporary directory unconditionally on exit.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const runtimePkgDir = path.join(repoRoot, 'packages', 'runtime');

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidera-runtime-pack-verify-'));

try {
  const gitHead = run('git', ['rev-parse', 'HEAD'], repoRoot);
  const gitStatus = run('git', ['status', '--porcelain'], repoRoot);
  const trackedTreeClean = gitStatus.length === 0;

  // 1. Build workspace
  run('npm', ['run', 'build'], repoRoot);

  // 2. Pack `@sidera/runtime` into tempRoot
  const packJsonRaw = run(
    'npm',
    ['pack', '--json', '--pack-destination', tempRoot],
    runtimePkgDir
  );
  const packInfo = JSON.parse(packJsonRaw);
  const firstPack = Array.isArray(packInfo) ? packInfo[0] : packInfo;
  if (!firstPack?.filename) {
    throw new Error(`Unexpected npm pack output: ${packJsonRaw}`);
  }

  const tgzPath = path.join(tempRoot, firstPack.filename);
  const tgzBytes = fs.readFileSync(tgzPath);
  const sha256 = crypto.createHash('sha256').update(tgzBytes).digest('hex');

  const tarEntries = run('tar', ['-ztf', tgzPath], tempRoot)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  if (!tarEntries.includes('package/dist/index.js') || !tarEntries.includes('package/dist/index.d.ts')) {
    throw new Error(
      `Packed tarball missing required dist entrypoints. Entries: ${tarEntries.join(', ')}`
    );
  }
  const forbiddenEntry = tarEntries.find(
    (entry) => entry.startsWith('package/src/') || entry.startsWith('package/test/')
  );
  if (forbiddenEntry) {
    throw new Error(`Packed tarball leaked source/test file: ${forbiddenEntry}`);
  }

  // 3. Set up external consumer directory outside monorepo
  const consumerDir = path.join(tempRoot, 'external-consumer');
  const installedPkgDir = path.join(consumerDir, 'node_modules', '@sidera', 'runtime');
  fs.mkdirSync(installedPkgDir, { recursive: true });

  // Symlink third-party runtime dependencies from workspace root node_modules so verification works 100% offline
  const runtimePkgJson = JSON.parse(
    fs.readFileSync(path.join(runtimePkgDir, 'package.json'), 'utf8')
  );
  for (const depName of Object.keys(runtimePkgJson.dependencies ?? {})) {
    const depSegs = depName.split('/');
    const pkgScopedDep = path.join(runtimePkgDir, 'node_modules', ...depSegs);
    const rootScopedDep = path.join(repoRoot, 'node_modules', ...depSegs);
    const srcDep = fs.existsSync(pkgScopedDep) ? pkgScopedDep : rootScopedDep;
    const dstDep = path.join(consumerDir, 'node_modules', ...depSegs);
    if (!fs.existsSync(srcDep)) {
      throw new Error(`Missing installed dependency "${depName}" at ${pkgScopedDep} or ${rootScopedDep}`);
    }
    fs.mkdirSync(path.dirname(dstDep), { recursive: true });
    fs.symlinkSync(srcDep, dstDep, 'dir');
  }

  // Extract actual packed tarball into consumer node_modules/@sidera/runtime
  run('tar', ['-zxf', tgzPath, '--strip-components=1', '-C', installedPkgDir], tempRoot);

  fs.writeFileSync(
    path.join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'external-l1-consumer', private: true, type: 'module' }, null, 2)
  );

  // 4. Run external consumer smoke script importing ONLY `@sidera/runtime`
  const smokeScript = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as runtimeMod from '@sidera/runtime';

assert.equal(typeof runtimeMod.createRuntime, 'function', 'createRuntime must be exported');
assert.equal(typeof runtimeMod.createScriptedDriver, 'function', 'createScriptedDriver must be exported');

const profileRoot = path.join(process.cwd(), 'tmp-profile');
fs.mkdirSync(profileRoot, { recursive: true });

const scripted = runtimeMod.createScriptedDriver({
  scripts: {
    claude: [
      {
        sessionId: 'sess-pack-1',
        turns: [
          {
            matchText: 'ping packed l1',
            deltas: ['pong ', 'from packed l1'],
            usage: { inputTokens: 12, outputTokens: 6 }
          }
        ]
      }
    ]
  }
});

const engine = runtimeMod.createRuntime({ driver: scripted });
const descriptors = engine.listDescriptors();
assert.ok(descriptors.length >= 6, 'Expected at least 6 built-in harness descriptors');

const session = await engine.openSession({
  runtimeId: 'claude',
  cwd: process.cwd(),
  profileRoot
});

const received = [];
const unsub = session.events((ev) => received.push(ev));
const outcome = await session.prompt('ping packed l1');
assert.equal(outcome.accepted, true, 'prompt should be accepted');
unsub();
await session.dispose();

console.log(JSON.stringify({ consumerOk: true, descriptors: descriptors.length, eventsSeen: received.length }));
`;
  fs.writeFileSync(path.join(consumerDir, 'smoke.mjs'), smokeScript, 'utf8');
  const consumerOut = JSON.parse(run(process.execPath, ['smoke.mjs'], consumerDir));

  console.log(
    JSON.stringify(
      {
        result: 'PASS',
        target: gitHead,
        trackedTreeClean,
        pack: {
          filename: firstPack.filename,
          size: tgzBytes.length,
          entries: tarEntries.length,
          sha256
        },
        consumer: consumerOut
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

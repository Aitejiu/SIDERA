#!/usr/bin/env node
/**
 * Standalone Tarball (`npm pack`) & External Consumer Verification Gate for `@sidera/orchestration` (L3).
 *
 * Verifies:
 * 1. Locked L1 Freeze Gate: `git diff 411e91412073511e220e22d840581af530a71bb4 -- packages/runtime` === 0 bytes.
 * 2. Locked L2 Freeze Gate: `git diff 4ae3ccef83cf2dcc1ad1b16a295493dd3e229b24 -- packages/agent` === 0 bytes.
 * 3. Workspace build (`npm run build`).
 * 4. Packs `@sidera/runtime`, `@sidera/agent`, and `@sidera/orchestration` into real `.tgz` tarballs via `npm pack`.
 * 5. Validates `@sidera/orchestration` tarball (`package/dist/index.js` and `package/dist/index.d.ts`, 0 `src/` or `test/` leaks).
 * 6. Creates a clean external ESM + strict TypeScript consumer in `/tmp/sidera-orchestration-pack-verify-*` OUTSIDE the monorepo,
 *    runs `tsc --noEmit --strict` against unpacked `@sidera/orchestration`, and runs an external smoke run via `createFakeActorHost`.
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
const agentPkgDir = path.join(repoRoot, 'packages', 'agent');
const orchPkgDir = path.join(repoRoot, 'packages', 'orchestration');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
// Re-locked L1 and L2 freeze commits for the Step 2 R2 repair round (feat/lower-layers-l4-seams fix(l1)/fix(l2) commits).
const LOCKED_L1_COMMIT = '411e91412073511e220e22d840581af530a71bb4';
const LOCKED_L2_COMMIT = '4ae3ccef83cf2dcc1ad1b16a295493dd3e229b24';

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidera-orchestration-pack-verify-'));

try {
  // 0. Enforce L1 & L2 freeze (`0 diff` on both lower layers)
  const l1Diff = run('git', ['diff', LOCKED_L1_COMMIT, '--', 'packages/runtime'], repoRoot);
  const l1Working = run('git', ['status', '--porcelain', '--', 'packages/runtime'], repoRoot);
  if (l1Diff.length > 0 || l1Working.length > 0) {
    throw new Error(
      `[L1_FREEZE_VIOLATION] packages/runtime has unauthorized changes relative to ${LOCKED_L1_COMMIT}!`
    );
  }

  const l2Diff = run('git', ['diff', LOCKED_L2_COMMIT, '--', 'packages/agent'], repoRoot);
  const l2Working = run('git', ['status', '--porcelain', '--', 'packages/agent'], repoRoot);
  if (l2Diff.length > 0 || l2Working.length > 0) {
    throw new Error(
      `[L2_FREEZE_VIOLATION] packages/agent has unauthorized changes relative to ${LOCKED_L2_COMMIT}!`
    );
  }

  if (!fs.existsSync(path.join(orchPkgDir, 'package.json'))) {
    throw new Error('packages/orchestration/package.json does not exist yet');
  }

  const gitHead = run('git', ['rev-parse', 'HEAD'], repoRoot);
  const gitStatus = run('git', ['status', '--porcelain'], repoRoot);
  const trackedTreeClean = gitStatus.length === 0;

  // 1. Build workspace
  run('npm', ['run', 'build'], repoRoot);

  // 2. Pack `@sidera/runtime`, `@sidera/agent`, and `@sidera/orchestration`
  const rtRaw = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', tempRoot], runtimePkgDir));
  const rtPack = Array.isArray(rtRaw) ? rtRaw[0] : rtRaw;
  const runtimeTgzPath = path.join(tempRoot, rtPack.filename);

  const agRaw = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', tempRoot], agentPkgDir));
  const agPack = Array.isArray(agRaw) ? agRaw[0] : agRaw;
  const agentTgzPath = path.join(tempRoot, agPack.filename);

  const orchRaw = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', tempRoot], orchPkgDir));
  const orchPack = Array.isArray(orchRaw) ? orchRaw[0] : orchRaw;
  if (!orchPack?.filename) {
    throw new Error(`Unexpected npm pack output for @sidera/orchestration: ${JSON.stringify(orchRaw)}`);
  }

  const orchTgzPath = path.join(tempRoot, orchPack.filename);
  const orchTgzBytes = fs.readFileSync(orchTgzPath);
  const sha256 = crypto.createHash('sha256').update(orchTgzBytes).digest('hex');

  const tarEntries = run('tar', ['-ztf', orchTgzPath], tempRoot)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  if (
    !tarEntries.includes('package/dist/index.js') ||
    !tarEntries.includes('package/dist/index.d.ts')
  ) {
    throw new Error(
      `Packed @sidera/orchestration tarball missing required dist entrypoints. Entries: ${tarEntries.join(', ')}`
    );
  }
  const forbiddenEntry = tarEntries.find(
    (entry) => entry.startsWith('package/src/') || entry.startsWith('package/test/')
  );
  if (forbiddenEntry) {
    throw new Error(`Packed @sidera/orchestration tarball leaked source/test file: ${forbiddenEntry}`);
  }

  // 3. Set up external consumer directory outside monorepo
  const consumerDir = path.join(tempRoot, 'external-l3-consumer');
  const installedRuntimeDir = path.join(consumerDir, 'node_modules', '@sidera', 'runtime');
  const installedAgentDir = path.join(consumerDir, 'node_modules', '@sidera', 'agent');
  const installedOrchDir = path.join(consumerDir, 'node_modules', '@sidera', 'orchestration');
  fs.mkdirSync(installedRuntimeDir, { recursive: true });
  fs.mkdirSync(installedAgentDir, { recursive: true });
  fs.mkdirSync(installedOrchDir, { recursive: true });

  run('tar', ['-zxf', runtimeTgzPath, '--strip-components=1', '-C', installedRuntimeDir], tempRoot);
  run('tar', ['-zxf', agentTgzPath, '--strip-components=1', '-C', installedAgentDir], tempRoot);
  run('tar', ['-zxf', orchTgzPath, '--strip-components=1', '-C', installedOrchDir], tempRoot);

  const runtimePkgJson = JSON.parse(fs.readFileSync(path.join(runtimePkgDir, 'package.json'), 'utf8'));
  const agentPkgJson = JSON.parse(fs.readFileSync(path.join(agentPkgDir, 'package.json'), 'utf8'));
  const orchPkgJson = JSON.parse(fs.readFileSync(path.join(orchPkgDir, 'package.json'), 'utf8'));

  const externalDeps = new Set([
    ...Object.keys(runtimePkgJson.dependencies ?? {}),
    ...Object.keys(agentPkgJson.dependencies ?? {}),
    ...Object.keys(orchPkgJson.dependencies ?? {}),
    '@types/node'
  ]);
  externalDeps.delete('@sidera/runtime');
  externalDeps.delete('@sidera/agent');
  externalDeps.delete('@sidera/orchestration');

  for (const depName of externalDeps) {
    const depSegs = depName.split('/');
    const candidates = [
      path.join(orchPkgDir, 'node_modules', ...depSegs),
      path.join(agentPkgDir, 'node_modules', ...depSegs),
      path.join(runtimePkgDir, 'node_modules', ...depSegs),
      path.join(repoRoot, 'node_modules', ...depSegs)
    ];
    const srcDep = candidates.find((p) => fs.existsSync(p));
    if (!srcDep) {
      throw new Error(`Missing installed dependency "${depName}" in workspace node_modules`);
    }
    const dstDep = path.join(consumerDir, 'node_modules', ...depSegs);
    fs.mkdirSync(path.dirname(dstDep), { recursive: true });
    fs.symlinkSync(srcDep, dstDep, 'dir');
  }

  fs.writeFileSync(
    path.join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'external-l3-consumer', private: true, type: 'module' }, null, 2)
  );
  fs.writeFileSync(
    path.join(consumerDir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: false
        },
        include: ['typecheck.ts']
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(consumerDir, 'typecheck.ts'),
    `import {
  createFakeActorHost,
  createOrchestrationHub,
  narrowPermissions,
  type ActorPort,
  type DecisionGate,
  type MessageAct,
  type OrchestrationHub,
  type OrchestrationStorePort,
  type SeatDefinition,
  type TaskRecord
} from '@sidera/orchestration';

export function verifyExports(
  dataDir: string,
  actorHost?: ActorPort,
  store?: OrchestrationStorePort
): OrchestrationHub {
  const fake = actorHost ?? createFakeActorHost();
  return createOrchestrationHub({
    dataDir,
    actorHost: fake,
    ...(store ? { store } : {})
  });
}
export type ExportChecks = [DecisionGate, MessageAct, SeatDefinition, TaskRecord];
export const checkNarrow = narrowPermissions;
`,
    'utf8'
  );
  run(tscBin, ['-p', path.join(consumerDir, 'tsconfig.json')], consumerDir);

  const smokeScript = `
import assert from 'node:assert/strict';
import path from 'node:path';
import * as orchMod from '@sidera/orchestration';

assert.equal(typeof orchMod.createOrchestrationHub, 'function', 'createOrchestrationHub must be exported');
assert.equal(typeof orchMod.createFakeActorHost, 'function', 'createFakeActorHost must be exported');
assert.equal(typeof orchMod.createL2ActorHost, 'function', 'createL2ActorHost must be exported');

const fakeHost = orchMod.createFakeActorHost({
  handlers: {
    coder: async (turn) => ({
      assistantText: 'implemented feature for ' + turn.seatId,
      outcome: 'completed'
    })
  }
});

const hub = orchMod.createOrchestrationHub({
  dataDir: path.join(process.cwd(), 'orch-data'),
  actorHost: fakeHost
});

const run = await hub.createRun({ objective: 'Verify packed L3 primitives' });
await run.seats.registerSeat({
  seatId: 'lead',
  name: 'Lead',
  runtimeId: 'antigravity'
});
await run.seats.registerSeat({
  seatId: 'coder',
  name: 'Coder',
  runtimeId: 'codex'
});
const task = await run.tasks.createTask({
  title: 'Build feature',
  spec: 'Implement calc'
});
assert.equal(task.status, 'ready');
await hub.dispose();

console.log(JSON.stringify({ consumerOk: true, runId: run.id, taskStatus: task.status }));
`;
  fs.writeFileSync(path.join(consumerDir, 'smoke.mjs'), smokeScript, 'utf8');
  const consumerOut = JSON.parse(run(process.execPath, ['smoke.mjs'], consumerDir));

  console.log(
    JSON.stringify(
      {
        result: 'PASS',
        target: gitHead,
        l1FreezeCommit: LOCKED_L1_COMMIT,
        l2FreezeCommit: LOCKED_L2_COMMIT,
        l1ZeroDiff: true,
        l2ZeroDiff: true,
        trackedTreeClean,
        pack: {
          filename: orchPack.filename,
          size: orchTgzBytes.length,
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

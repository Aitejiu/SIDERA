#!/usr/bin/env node
/**
 * Standalone Tarball (`npm pack`) & External Consumer Verification Gate for `@sidera/agent` (L2).
 *
 * Verifies:
 * 1. Locked L1 Freeze Gate: `git diff 411e91412073511e220e22d840581af530a71bb4 -- packages/runtime` === 0 bytes.
 * 2. Workspace build (`npm run build`).
 * 3. Packs BOTH `@sidera/runtime` and `@sidera/agent` into real `.tgz` tarballs via `npm pack`.
 * 4. Validates `@sidera/agent` tarball (`package/dist/index.js` and `package/dist/index.d.ts`, 0 `src/` or `test/` leaks).
 * 5. Creates a clean external ESM + strict TypeScript consumer in `/tmp/sidera-agent-pack-verify-*` OUTSIDE the monorepo,
 *    runs `tsc --noEmit --strict` against unpacked `@sidera/agent`, and runs an external smoke session via `createFakeRuntime`.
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
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
// Re-locked L1 and L2 freeze commits for the Step 1B seams pass.
const LOCKED_L1_COMMIT = '411e91412073511e220e22d840581af530a71bb4';
const LOCKED_L2_COMMIT = '012b6363e75bf5ae268473074d8092cee3e796c6';

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sidera-agent-pack-verify-'));

try {
  // 0. Enforce L1 & L2 freeze (`0 diff` on locked lower layers without explicit approved bump)
  const l1Diff = run('git', ['diff', LOCKED_L1_COMMIT, '--', 'packages/runtime'], repoRoot);
  const l1WorkingDiff = run('git', ['status', '--porcelain', '--', 'packages/runtime'], repoRoot);
  if (l1Diff.length > 0 || l1WorkingDiff.length > 0) {
    throw new Error(
      `[L1_FREEZE_VIOLATION] packages/runtime has unauthorized changes relative to locked L1 commit ${LOCKED_L1_COMMIT}! Submit an L1 change request first.`
    );
  }
  const l2Diff = run('git', ['diff', LOCKED_L2_COMMIT, '--', 'packages/agent'], repoRoot);
  const l2WorkingDiff = run('git', ['status', '--porcelain', '--', 'packages/agent'], repoRoot);
  if (l2Diff.length > 0 || l2WorkingDiff.length > 0) {
    throw new Error(
      `[L2_FREEZE_VIOLATION] packages/agent has unauthorized changes relative to locked L2 commit ${LOCKED_L2_COMMIT}! Submit an L2 change request first.`
    );
  }

  const gitHead = run('git', ['rev-parse', 'HEAD'], repoRoot);
  const gitStatus = run('git', ['status', '--porcelain'], repoRoot);
  const trackedTreeClean = gitStatus.length === 0;

  // 1. Build workspace
  run('npm', ['run', 'build'], repoRoot);

  // 2. Pack `@sidera/runtime` and `@sidera/agent`
  const runtimePackRaw = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', tempRoot], runtimePkgDir)
  );
  const runtimePack = Array.isArray(runtimePackRaw) ? runtimePackRaw[0] : runtimePackRaw;
  const runtimeTgzPath = path.join(tempRoot, runtimePack.filename);

  const agentPackRaw = JSON.parse(
    run('npm', ['pack', '--json', '--pack-destination', tempRoot], agentPkgDir)
  );
  const agentPack = Array.isArray(agentPackRaw) ? agentPackRaw[0] : agentPackRaw;
  if (!agentPack?.filename) {
    throw new Error(`Unexpected npm pack output for @sidera/agent: ${JSON.stringify(agentPackRaw)}`);
  }

  const agentTgzPath = path.join(tempRoot, agentPack.filename);
  const agentTgzBytes = fs.readFileSync(agentTgzPath);
  const sha256 = crypto.createHash('sha256').update(agentTgzBytes).digest('hex');

  const tarEntries = run('tar', ['-ztf', agentTgzPath], tempRoot)
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

  if (
    !tarEntries.includes('package/dist/index.js') ||
    !tarEntries.includes('package/dist/index.d.ts')
  ) {
    throw new Error(
      `Packed @sidera/agent tarball missing required dist entrypoints. Entries: ${tarEntries.join(', ')}`
    );
  }
  const forbiddenEntry = tarEntries.find(
    (entry) => entry.startsWith('package/src/') || entry.startsWith('package/test/')
  );
  if (forbiddenEntry) {
    throw new Error(`Packed @sidera/agent tarball leaked source/test file: ${forbiddenEntry}`);
  }

  // 3. Set up external consumer directory outside monorepo
  const consumerDir = path.join(tempRoot, 'external-l2-consumer');
  const installedRuntimeDir = path.join(consumerDir, 'node_modules', '@sidera', 'runtime');
  const installedAgentDir = path.join(consumerDir, 'node_modules', '@sidera', 'agent');
  fs.mkdirSync(installedRuntimeDir, { recursive: true });
  fs.mkdirSync(installedAgentDir, { recursive: true });

  run('tar', ['-zxf', runtimeTgzPath, '--strip-components=1', '-C', installedRuntimeDir], tempRoot);
  run('tar', ['-zxf', agentTgzPath, '--strip-components=1', '-C', installedAgentDir], tempRoot);

  const runtimePkgJson = JSON.parse(
    fs.readFileSync(path.join(runtimePkgDir, 'package.json'), 'utf8')
  );
  const agentPkgJson = JSON.parse(fs.readFileSync(path.join(agentPkgDir, 'package.json'), 'utf8'));

  const externalDeps = new Set([
    ...Object.keys(runtimePkgJson.dependencies ?? {}),
    ...Object.keys(agentPkgJson.dependencies ?? {}),
    '@types/node'
  ]);
  externalDeps.delete('@sidera/runtime');
  externalDeps.delete('@sidera/agent');

  for (const depName of externalDeps) {
    const depSegs = depName.split('/');
    const candidates = [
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
    JSON.stringify({ name: 'external-l2-consumer', private: true, type: 'module' }, null, 2)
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
  createAgentWorkspace,
  createFakeRuntime,
  type AgentPlugin,
  type AgentProfile,
  type AgentWorkspace,
  type BeforeMountPluginContext,
  type RuntimePort,
  type SessionStorePort
} from '@sidera/agent';

export function verifyExports(dataDir: string, rt?: RuntimePort, store?: SessionStorePort): AgentWorkspace {
  const fake = rt ?? createFakeRuntime();
  return createAgentWorkspace({ dataDir, runtime: fake, ...(store ? { sessionStore: store } : {}) });
}
export function verifyPluginEnv(ctx: BeforeMountPluginContext): Record<string, string | null> {
  ctx.setEnv('SIDERA_CHAT_ID', ctx.sessionId);
  ctx.setEnv('NULL_VAR', null);
  return ctx.env;
}
export type ExportChecks = [AgentPlugin, AgentProfile];
`,
    'utf8'
  );
  run(tscBin, ['-p', path.join(consumerDir, 'tsconfig.json')], consumerDir);

  const smokeScript = `
import assert from 'node:assert/strict';
import path from 'node:path';
import * as agentMod from '@sidera/agent';

assert.equal(typeof agentMod.createAgentWorkspace, 'function', 'createAgentWorkspace must be exported');
assert.equal(typeof agentMod.createFakeRuntime, 'function', 'createFakeRuntime must be exported');
assert.equal(typeof agentMod.createSideraRuntimeAdapter, 'function', 'createSideraRuntimeAdapter must be exported');

const fakeRuntime = agentMod.createFakeRuntime({
  turns: [
    {
      replyText: 'hello from packed l2 agent',
      usage: { inputTokens: 15, outputTokens: 7 }
    }
  ]
});

const envPlugin = {
  id: 'packed-l2-env-smoke',
  onBeforeMount(ctx) {
    ctx.setEnv('SIDERA_CHAT_ID', ctx.sessionId);
    ctx.setEnv('NULL_VAR', null);
  }
};

const workspace = agentMod.createAgentWorkspace({
  dataDir: path.join(process.cwd(), 'agent-data'),
  runtime: fakeRuntime,
  plugins: [envPlugin],
  handoff: false
});

const presets = workspace.profiles.listPresets();
assert.ok(presets.length >= 4, 'Expected built-in single-agent presets');

const session = await workspace.openSession({
  cwd: process.cwd(),
  runtimeId: 'claude'
});
const turn = await session.send('ping packed l2');
assert.equal(turn.assistantText, 'hello from packed l2 agent');
assert.equal(session.isBusy, false, 'isBusy getter must be available on AgentSession');
const opened = fakeRuntime.getOpenedSessions()[0];
assert.equal(
  opened?.options.env?.SIDERA_CHAT_ID,
  session.id,
  'setEnv SIDERA_CHAT_ID must forward into RuntimePort.openSession options.env'
);
assert.equal(
  opened?.options.env?.NULL_VAR,
  null,
  'setEnv null value must forward into RuntimePort.openSession options.env'
);
const ledger = await session.readLedger();
assert.ok(ledger.length >= 1, 'Expected ledger entry recorded');
await workspace.dispose();

console.log(JSON.stringify({ consumerOk: true, presets: presets.length, ledgerEntries: ledger.length, envForwarded: true }));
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
          filename: agentPack.filename,
          size: agentTgzBytes.length,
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

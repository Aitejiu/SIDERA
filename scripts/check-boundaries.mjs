#!/usr/bin/env node
// Cleanroom Four-Layer & L1 Orthogonal Boundary Guard
//
// Enforces at CI/compile time:
// 1. Unidirectional layer dependency: L1 (@sidera/runtime) <- L2 (@sidera/agent) <- L3 (@sidera/orchestration) <- L4 (apps/<app>)
// 2. No cross-workspace deep relative or internal `/src/` imports
// 3. L1 (@sidera/runtime) zero-database rule (no better-sqlite3 / node:sqlite / ORM)
// 4. L1 single-seam library isolation:
//    - `@botiverse/oar` (and subpaths) ONLY in `packages/runtime/src/drivers/oar/**`
//    - `smol-toml` ONLY in `packages/runtime/src/core/codecs.ts`
//    - `@anthropic-ai/sandbox-runtime` ONLY in `packages/runtime/src/modules/permission-mount/**`
//    - `@modelcontextprotocol/sdk` (within L1) ONLY in `packages/runtime/src/modules/mcp-mount/**`
// 5. L1 `contracts/**` purity: zero imports from `drivers/**`, `modules/**`, or `harnesses/**`
// 6. L1 orthogonal decomposition (`modules/<mod>` x `harnesses/<cli>`):
//    - `src/modules/<mA>` never imports sibling `src/modules/<mB>`, `src/harnesses/**`, or `src/drivers/**`
//    - `src/modules/**` never contains hardcoded vendor CLI names or vendor home env names
//    - `src/harnesses/<hA>` never imports sibling `src/harnesses/<hB>`
// 7. L4 Composition Root & Domain-Scoped Layer Access (`apps/server` & `apps/web`):
//    - `apps/web/**` never imports `@sidera/runtime`, `@sidera/agent`, or `@sidera/orchestration`
//    - `apps/web/src` root only keeps `main.tsx` + type shims; `shared/**` only imports shared; `panels/<panel>/**` are sibling-isolated and never import `shell/**`; retired `/api/resources` + `/api/runtime-configs` calls are forbidden
//    - `apps/server/src/modules/<mod>` sibling modules never import each other
//    - `@sidera/runtime` inside `apps/server/src/**` is ONLY allowed in `composition.ts` and `modules/runtimes/**`,
//      and `modules/runtimes/**` is strictly forbidden from calling `.openSession(`
//    - `modules/{chats,roles,skills,connections}/**` only touch `@sidera/agent` (never `@sidera/runtime` or `@sidera/orchestration`); legacy `modules/resources` is forbidden
//    - `modules/task-space/**` only touches `@sidera/orchestration` / `@sidera/agent` (never `@sidera/runtime`)
//    - `modules/{remote-access,workspace-drawer,workspace-terminal,federation,peer-transfer,shares}/**` are pure L4 peripheral modules (0 `@sidera/*` lower-layer imports)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const LOCKED_L1_COMMIT = '411e91412073511e220e22d840581af530a71bb4';
const LOCKED_L2_COMMIT = '012b6363e75bf5ae268473074d8092cee3e796c6';
const LOCKED_L3_COMMIT = '81b47b884e14ace1c5b74e558db51eb80ecc8b19';

const LAYER_RANK = new Map([
  ['packages/runtime', 1],
  ['packages/agent', 2],
  ['packages/orchestration', 3]
]);

const PACKAGE_TO_WORKSPACE = new Map([
  ['@sidera/runtime', 'packages/runtime'],
  ['@sidera/agent', 'packages/agent'],
  ['@sidera/orchestration', 'packages/orchestration']
]);

const FORBIDDEN_L1_DB_PACKAGES = new Set([
  'better-sqlite3',
  'node:sqlite',
  'sqlite',
  'sqlite3',
  'drizzle-orm',
  'kysely',
  '@prisma/client'
]);

const FORBIDDEN_L2_PACKAGES = new Set([
  ...FORBIDDEN_L1_DB_PACKAGES,
  'fastify',
  'express',
  'koa',
  'hono',
  'react',
  'react-dom'
]);

// Forbidden vendor string literals & vendor home env vars inside `packages/runtime/src/modules/**`
const FORBIDDEN_VENDOR_PATTERNS_IN_MODULES = [
  { label: 'vendor literal "claude"', regex: /['"`]claude['"`]/i },
  { label: 'vendor literal "codex"', regex: /['"`]codex['"`]/i },
  { label: 'vendor literal "antigravity"', regex: /['"`]antigravity['"`]/i },
  { label: 'vendor literal "agy"', regex: /['"`]agy['"`]/i },
  { label: 'vendor literal "opencode"', regex: /['"`]opencode['"`]/i },
  { label: 'vendor literal "pi"', regex: /['"`]pi['"`]/i },
  { label: 'vendor literal "dsh"', regex: /['"`]dsh['"`]/i },
  { label: 'vendor literal "kimi"', regex: /['"`]kimi(?:-code)?['"`]/i },
  { label: 'vendor literal "grok"', regex: /['"`]grok['"`]/i },
  { label: 'vendor literal "qwen"', regex: /['"`]qwen['"`]/i },
  { label: 'vendor literal "qoder"', regex: /['"`]qoder(?:cli)?['"`]/i },
  { label: 'vendor literal "codebuddy"', regex: /['"`]codebuddy['"`]/i },
  { label: 'vendor literal "devin"', regex: /['"`]devin['"`]/i },
  { label: 'vendor literal "bottega"', regex: /['"`]bottega['"`]/i },
  { label: 'vendor literal "factory"', regex: /['"`]factory['"`]/i },
  { label: 'vendor literal "muse"', regex: /['"`]muse['"`]/i },
  {
    label: 'vendor home env identifier',
    regex: /\b(?:CODEX_HOME|CLAUDE_CONFIG_DIR|GEMINI_HOME|PI_CODING_AGENT_DIR|OAR_PI_AGENT_DIR|DSH_HOME|OPENCODE_CONFIG|OPENCODE_CONFIG_DIR|OPENCODE_CONFIG_CONTENT|KIMI_CODE_HOME|GROK_HOME|QWEN_HOME|QODER_HOME|CODEBUDDY_CONFIG_DIR|BOTTEGA_HOME|FACTORY_HOME_OVERRIDE|MUSE_INSTALL_DIR)\b/
  }
];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function stripComments(source) {
  // Remove block comments and single-line comments while preserving string literals
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    (match, strLiteral) => (strLiteral ? strLiteral : '')
  );
}

function extractModuleSpecifiers(cleanSource) {
  const specs = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(cleanSource)) !== null) {
      if (m[1]) specs.push(m[1]);
    }
  }
  return specs;
}

function collectSourceFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function discoverWorkspaces() {
  const workspaces = [];
  for (const group of ['packages', 'apps']) {
    const groupDir = path.join(repoRoot, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const wsRel = `${group}/${entry.name}`;
      const pkgJsonPath = path.join(repoRoot, wsRel, 'package.json');
      if (fs.existsSync(pkgJsonPath)) {
        const rank = LAYER_RANK.get(wsRel) ?? (group === 'apps' ? 4 : 99);
        workspaces.push({ wsRel, absDir: path.join(repoRoot, wsRel), rank });
      }
    }
  }
  return workspaces;
}

function resolveImportTarget(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  // Strip `.js` / `.mjs` extension used under NodeNext TS imports
  const normalized = base.replace(/\.(?:js|mjs|cjs)$/, '');
  for (const candidate of [
    base,
    normalized,
    `${normalized}.ts`,
    `${normalized}.tsx`,
    path.join(normalized, 'index.ts'),
    path.join(base, 'index.ts')
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return normalized;
}

function getModuleUnit(relFromRuntimeSrc) {
  // e.g. "modules/auth-mount.ts" -> "auth-mount"
  // e.g. "modules/mcp-mount/bridge.ts" -> "mcp-mount"
  if (!relFromRuntimeSrc.startsWith('modules/')) return null;
  const rest = relFromRuntimeSrc.slice('modules/'.length);
  const firstSeg = rest.split('/')[0] ?? '';
  return firstSeg.replace(/\.(?:ts|tsx|js|mjs)$/, '');
}

function getHarnessUnit(relFromRuntimeSrc) {
  if (!relFromRuntimeSrc.startsWith('harnesses/')) return null;
  const rest = relFromRuntimeSrc.slice('harnesses/'.length);
  const firstSeg = rest.split('/')[0] ?? '';
  return firstSeg.replace(/\.(?:ts|tsx|js|mjs)$/, '');
}

const workspaces = discoverWorkspaces();
const violations = [];
const retiredCheckedFiles = new Set();
let totalFilesChecked = 0;

for (const ws of workspaces) {
  const files = [
    ...collectSourceFiles(path.join(ws.absDir, 'src')),
    ...collectSourceFiles(path.join(ws.absDir, 'test'))
  ];

  for (const file of files) {
    totalFilesChecked += 1;
    const relRepo = toPosix(path.relative(repoRoot, file));
    const isSrcFile = relRepo.startsWith(`${ws.wsRel}/src/`);
    const raw = fs.readFileSync(file, 'utf8');
    const clean = stripComments(raw);
    const specs = extractModuleSpecifiers(clean);

    for (const spec of specs) {
      // 1. Check cross-workspace package imports & unidirectional layer rank
      for (const [pkgName, targetWsRel] of PACKAGE_TO_WORKSPACE.entries()) {
        if (spec === pkgName || spec.startsWith(`${pkgName}/`)) {
          if (spec !== pkgName) {
            violations.push(
              `${relRepo}: deep subpath import "${spec}" is forbidden; import only from public root "${pkgName}".`
            );
          }
          const targetRank = LAYER_RANK.get(targetWsRel) ?? 99;
          if (targetWsRel !== ws.wsRel && targetRank > ws.rank) {
            violations.push(
              `${relRepo}: layer rank ${ws.rank} (${ws.wsRel}) cannot import higher layer rank ${targetRank} (${pkgName}).`
            );
          }
        }
      }

      // 2. Check relative imports escaping workspace root
      if (spec.startsWith('.')) {
        const resolved = resolveImportTarget(file, spec);
        if (resolved && !resolved.startsWith(`${ws.absDir}${path.sep}`)) {
          violations.push(
            `${relRepo}: relative import "${spec}" escapes workspace root "${ws.wsRel}".`
          );
        }
      }

      // 3. Global OAR isolation: `@botiverse/oar` ONLY allowed inside `packages/runtime/src/drivers/oar/**`
      //    (and never in L2/L3/L4 or outside `drivers/oar/` in L1 src)
      if (spec === '@botiverse/oar' || spec.startsWith('@botiverse/oar/')) {
        const allowedInL1OarDriver = relRepo.startsWith('packages/runtime/src/drivers/oar/');
        if (!allowedInL1OarDriver) {
          violations.push(
            `${relRepo}: "${spec}" is strictly isolated to "packages/runtime/src/drivers/oar/**".`
          );
        }
      }

      // 4. L1 (@sidera/runtime) specific rules
      if (ws.wsRel === 'packages/runtime') {
        if (FORBIDDEN_L1_DB_PACKAGES.has(spec)) {
          violations.push(
            `${relRepo}: database dependency "${spec}" is forbidden in L1 @sidera/runtime (0-DB rule).`
          );
        }

        if (isSrcFile) {
          if (spec === 'smol-toml' && relRepo !== 'packages/runtime/src/core/codecs.ts') {
            violations.push(
              `${relRepo}: "smol-toml" is strictly isolated to single-file seam "packages/runtime/src/core/codecs.ts".`
            );
          }
          if (
            (spec === '@anthropic-ai/sandbox-runtime' ||
              spec.startsWith('@anthropic-ai/sandbox-runtime/')) &&
            !relRepo.startsWith('packages/runtime/src/modules/permission-mount/')
          ) {
            violations.push(
              `${relRepo}: "@anthropic-ai/sandbox-runtime" is strictly isolated to "packages/runtime/src/modules/permission-mount/**".`
            );
          }
          if (
            (spec === '@modelcontextprotocol/sdk' ||
              spec.startsWith('@modelcontextprotocol/sdk/')) &&
            !relRepo.startsWith('packages/runtime/src/modules/mcp-mount/')
          ) {
            violations.push(
              `${relRepo}: "@modelcontextprotocol/sdk" inside L1 is strictly isolated to "packages/runtime/src/modules/mcp-mount/**".`
            );
          }

          const runtimeSrcDir = path.join(ws.absDir, 'src');
          const relRuntimeSrc = toPosix(path.relative(runtimeSrcDir, file));

          if (spec.startsWith('.')) {
            const resolved = resolveImportTarget(file, spec);
            if (resolved && resolved.startsWith(`${runtimeSrcDir}${path.sep}`)) {
              const targetRelSrc = toPosix(path.relative(runtimeSrcDir, resolved));

              // 5. `contracts/**` purity
              if (
                relRuntimeSrc.startsWith('contracts/') &&
                !targetRelSrc.startsWith('contracts/')
              ) {
                violations.push(
                  `${relRepo}: contracts file cannot import implementation file "src/${targetRelSrc}".`
                );
              }

              // 6. `modules/*` orthogonality
              const fromMod = getModuleUnit(relRuntimeSrc);
              if (fromMod && relRuntimeSrc !== 'modules/index.ts') {
                const toMod = getModuleUnit(targetRelSrc);
                if (toMod && toMod !== fromMod) {
                  violations.push(
                    `${relRepo}: module "${fromMod}" cannot import sibling module "${toMod}" ("src/${targetRelSrc}").`
                  );
                }
                if (targetRelSrc.startsWith('harnesses/')) {
                  violations.push(
                    `${relRepo}: horizontal module "${fromMod}" cannot import vendor harness "src/${targetRelSrc}".`
                  );
                }
                if (targetRelSrc.startsWith('drivers/')) {
                  violations.push(
                    `${relRepo}: horizontal module "${fromMod}" cannot import driver "src/${targetRelSrc}".`
                  );
                }
              }

              // 7. `harnesses/*` sibling isolation
              const fromHarness = getHarnessUnit(relRuntimeSrc);
              if (fromHarness && relRuntimeSrc !== 'harnesses/index.ts') {
                const toHarness = getHarnessUnit(targetRelSrc);
                if (toHarness && toHarness !== fromHarness) {
                  violations.push(
                    `${relRepo}: vendor harness "${fromHarness}" cannot import sibling harness "${toHarness}" ("src/${targetRelSrc}").`
                  );
                }
              }
            }
          }
        }
      }

      // 7b. L2 (@sidera/agent) specific rules
      if (ws.wsRel === 'packages/agent') {
        if (FORBIDDEN_L2_PACKAGES.has(spec)) {
          violations.push(
            `${relRepo}: package "${spec}" is forbidden in L2 @sidera/agent (headless 0-DB / 0-HTTP / 0-UI rule).`
          );
        }
        if (isSrcFile) {
          if (
            (spec === '@sidera/runtime' || spec.startsWith('@sidera/runtime/')) &&
            relRepo !== 'packages/agent/src/adapters/sidera-runtime.ts'
          ) {
            violations.push(
              `${relRepo}: "@sidera/runtime" inside L2 src is strictly isolated to single-file seam "packages/agent/src/adapters/sidera-runtime.ts" (use RuntimePort elsewhere).`
            );
          }

          const agentSrcDir = path.join(ws.absDir, 'src');
          const relAgentSrc = toPosix(path.relative(agentSrcDir, file));
          if (spec.startsWith('.')) {
            const resolved = resolveImportTarget(file, spec);
            if (resolved && resolved.startsWith(`${agentSrcDir}${path.sep}`)) {
              const targetRelSrc = toPosix(path.relative(agentSrcDir, resolved));

              if (
                relAgentSrc.startsWith('contracts/') &&
                !targetRelSrc.startsWith('contracts/')
              ) {
                violations.push(
                  `${relRepo}: L2 contracts file cannot import implementation file "src/${targetRelSrc}".`
                );
              }

              if (relAgentSrc.startsWith('plugins/') && relAgentSrc !== 'plugins/index.ts') {
                const fromPlugin = relAgentSrc.slice('plugins/'.length).split('/')[0]?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
                if (targetRelSrc.startsWith('plugins/') && targetRelSrc !== 'plugins/index.ts') {
                  const toPlugin = targetRelSrc.slice('plugins/'.length).split('/')[0]?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
                  if (fromPlugin && toPlugin && fromPlugin !== toPlugin) {
                    violations.push(
                      `${relRepo}: L2 plugin "${fromPlugin}" cannot import sibling plugin "${toPlugin}" ("src/${targetRelSrc}").`
                    );
                  }
                }
              }
            }
          }
        }
      }

      // 7c. L3 (@sidera/orchestration) specific rules
      if (ws.wsRel === 'packages/orchestration') {
        if (FORBIDDEN_L2_PACKAGES.has(spec)) {
          violations.push(
            `${relRepo}: package "${spec}" is forbidden in L3 @sidera/orchestration (headless 0-DB / 0-HTTP / 0-UI rule).`
          );
        }
        if (spec === '@sidera/runtime' || spec.startsWith('@sidera/runtime/')) {
          violations.push(
            `${relRepo}: L3 @sidera/orchestration must not import L1 "${spec}" directly; go through L2 via ActorPort ("src/adapters/l2-actor.ts").`
          );
        }
        if (isSrcFile) {
          if (
            (spec === '@sidera/agent' || spec.startsWith('@sidera/agent/')) &&
            relRepo !== 'packages/orchestration/src/adapters/l2-actor.ts'
          ) {
            violations.push(
              `${relRepo}: "@sidera/agent" inside L3 src is strictly isolated to single-file seam "packages/orchestration/src/adapters/l2-actor.ts" (use ActorPort elsewhere).`
            );
          }

          const orchSrcDir = path.join(ws.absDir, 'src');
          const relOrchSrc = toPosix(path.relative(orchSrcDir, file));
          if (spec.startsWith('.')) {
            const resolved = resolveImportTarget(file, spec);
            if (resolved && resolved.startsWith(`${orchSrcDir}${path.sep}`)) {
              const targetRelSrc = toPosix(path.relative(orchSrcDir, resolved));

              if (
                relOrchSrc.startsWith('contracts/') &&
                !targetRelSrc.startsWith('contracts/')
              ) {
                violations.push(
                  `${relRepo}: L3 contracts file cannot import implementation file "src/${targetRelSrc}".`
                );
              }

              if (
                relOrchSrc.startsWith('primitives/') &&
                relOrchSrc !== 'primitives/index.ts'
              ) {
                const fromPrim = relOrchSrc
                  .slice('primitives/'.length)
                  .split('/')[0]
                  ?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
                if (
                  targetRelSrc.startsWith('primitives/') &&
                  targetRelSrc !== 'primitives/index.ts'
                ) {
                  const toPrim = targetRelSrc
                    .slice('primitives/'.length)
                    .split('/')[0]
                    ?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
                  if (fromPrim && toPrim && fromPrim !== toPrim) {
                    violations.push(
                      `${relRepo}: L3 orthogonal primitive "${fromPrim}" cannot import sibling primitive "${toPrim}" ("src/${targetRelSrc}").`
                    );
                  }
                }
                if (targetRelSrc.startsWith('adapters/') || targetRelSrc.startsWith('core/')) {
                  violations.push(
                    `${relRepo}: L3 primitive "${fromPrim}" cannot import "${targetRelSrc}" (primitives depend only on contracts and Node built-ins).`
                  );
                }
              }
            }
          }
        }
      }

      // 8. L4 Domain-Scoped Layer Access & Sibling Isolation (`apps/server` & `apps/web`)
      if (ws.wsRel === 'apps/web') {
        if (
          spec === '@sidera/runtime' ||
          spec.startsWith('@sidera/runtime/') ||
          spec === '@sidera/agent' ||
          spec.startsWith('@sidera/agent/') ||
          spec === '@sidera/orchestration' ||
          spec.startsWith('@sidera/orchestration/')
        ) {
          violations.push(
            `${relRepo}: browser workspace "apps/web" must not import Node SDK "${spec}"; consume typed HTTP/SSE DTOs instead.`
          );
        }
        if (isSrcFile && spec.startsWith('.')) {
          const resolvedPath = path.resolve(path.dirname(file), spec);
          const webSrcDir = path.join(ws.absDir, 'src');
          const relSrcPath = toPosix(path.relative(webSrcDir, resolvedPath));
          if (relRepo.startsWith('apps/web/src/shared/')) {
            if (relSrcPath.startsWith('shell/') || relSrcPath.startsWith('panels/')) {
              violations.push(
                `${relRepo}: shared/** must stay pure and cannot import "${spec}" ("src/${relSrcPath}").`
              );
            }
          }
          const panelMatch = /^apps\/web\/src\/panels\/([^/]+)\//.exec(relRepo);
          if (panelMatch) {
            const targetPanel = /^panels\/([^/]+)\//.exec(relSrcPath);
            if (targetPanel && targetPanel[1] !== panelMatch[1]) {
              violations.push(
                `${relRepo}: panel "${panelMatch[1]}" cannot import sibling panel "${targetPanel[1]}" ("src/${relSrcPath}").`
              );
            }
            if (!/\.test\./.test(file) && relSrcPath.startsWith('shell/')) {
              violations.push(
                `${relRepo}: panel production code cannot import shell/** ("src/${relSrcPath}"); consume shared/* or ctx slots instead.`
              );
            }
          }
        }
        const isTestSource = /\.test\./.test(file);
        if (!retiredCheckedFiles.has(file)) {
        retiredCheckedFiles.add(file);
        for (const line of raw.split(/\r?\n/)) {
          if (/location\.pathname\.startsWith\(\s*['"]\/runtime-configs['"]\s*\)/.test(line)) continue;
          if (/\/api\/(?:resources|runtime-configs)/.test(line) && /\.(?:includes|startsWith)\(/.test(line)) continue;
          if (isTestSource && /expect\(|assert|\.some\(|\.filter\(/.test(line)) continue;
          const requests =
            /\b(?:api|useGet|scopedApi|fetch)\s*\([^;]*['"`](?:\/api\/)?(?:resources|runtime-configs)(?:[/?'"`:]|$)/.test(line) ||
            /['"`]\/api\/(?:resources|runtime-configs)(?:[/?#'"`]|$)/.test(line);
          if (requests) {
            violations.push(
              `${relRepo}: retired /api/resources or /api/runtime-configs call detected; use /api/skills, /api/connections/mcps, or /api/roles instead.`
            );
          }
        }
        }
      }

      if (ws.wsRel === 'apps/server' && isSrcFile) {
        const serverSrcDir = path.join(ws.absDir, 'src');
        const relServerSrc = toPosix(path.relative(serverSrcDir, file));

        // 8a. Domain-scoped `@sidera/*` lower-layer access inside `apps/server/src/**`
        if (spec === '@sidera/runtime' || spec.startsWith('@sidera/runtime/')) {
          const allowedL1 =
            relServerSrc === 'composition.ts' || relServerSrc.startsWith('modules/runtimes/');
          if (!allowedL1) {
            violations.push(
              `${relRepo}: "@sidera/runtime" inside apps/server/src is strictly limited to "src/composition.ts" and "src/modules/runtimes/**".`
            );
          }
        }

        if (
          relServerSrc.startsWith('modules/runtimes/') &&
          (spec === '@sidera/agent' ||
            spec.startsWith('@sidera/agent/') ||
            spec === '@sidera/orchestration' ||
            spec.startsWith('@sidera/orchestration/'))
        ) {
          violations.push(
            `${relRepo}: L4 runtimes module owns L1 runtime maintenance only and must not import "${spec}".`
          );
        }

        if (
          /^modules\/(?:chats|roles|skills|connections)\//.test(relServerSrc) &&
          (spec === '@sidera/orchestration' || spec.startsWith('@sidera/orchestration/'))
        ) {
          violations.push(
            `${relRepo}: L4 single-agent/studio module "${relServerSrc}" must not import L3 "${spec}".`
          );
        }

        if (
          /^modules\/(?:remote-access|workspace-drawer|workspace-terminal|federation|peer-transfer|shares)\//.test(relServerSrc) &&
          (spec === '@sidera/runtime' ||
            spec.startsWith('@sidera/runtime/') ||
            spec === '@sidera/agent' ||
            spec.startsWith('@sidera/agent/') ||
            spec === '@sidera/orchestration' ||
            spec.startsWith('@sidera/orchestration/'))
        ) {
          violations.push(
            `${relRepo}: pure L4 peripheral module "${relServerSrc}" must have 0 lower-layer SDK dependencies (found "${spec}").`
          );
        }

        // 8b. Sibling server module isolation (`apps/server/src/modules/<mod>`)
        if (spec.startsWith('.') && relServerSrc.startsWith('modules/')) {
          const fromMod = relServerSrc
            .slice('modules/'.length)
            .split('/')[0]
            ?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
          const resolved = resolveImportTarget(file, spec);
          if (resolved && resolved.startsWith(`${path.join(serverSrcDir, 'modules')}${path.sep}`)) {
            const toRel = toPosix(path.relative(path.join(serverSrcDir, 'modules'), resolved));
            const toMod = toRel.split('/')[0]?.replace(/\.(?:ts|tsx|js|mjs)$/, '');
            if (fromMod && toMod && fromMod !== toMod && relServerSrc !== 'modules/index.ts') {
              violations.push(
                `${relRepo}: L4 server module "${fromMod}" cannot import sibling server module "${toMod}". Wire cross-domain adapters in "src/composition.ts".`
              );
            }
          }
        }
      }

      if (ws.rank === 4 && isSrcFile && spec.startsWith('.')) {
        const panelsDir = path.join(ws.absDir, 'src', 'panels');
        if (file.startsWith(`${panelsDir}${path.sep}`)) {
          const fromPanel = toPosix(path.relative(panelsDir, file)).split('/')[0];
          const resolved = resolveImportTarget(file, spec);
          if (resolved && resolved.startsWith(`${panelsDir}${path.sep}`)) {
            const toPanel = toPosix(path.relative(panelsDir, resolved)).split('/')[0];
            if (fromPanel && toPanel && fromPanel !== toPanel) {
              violations.push(
                `${relRepo}: UI panel "${fromPanel}" cannot import sibling UI panel "${toPanel}".`
              );
            }
          }
        }
      }
    }

    // 8c. Ban `.openSession(` inside `apps/server/src/modules/runtimes/**` so runtime maintenance never bypasses L2
    if (relRepo.startsWith('apps/server/src/modules/runtimes/') && /\.\s*openSession\s*\(/.test(clean)) {
      violations.push(
        `${relRepo}: L4 runtimes maintenance module is forbidden from calling ".openSession(" on L1; all conversation sessions must run through L2 (@sidera/agent).`
      );
    }

    // 9. Vendor literal ban inside `packages/runtime/src/modules/**`
    if (
      relRepo.startsWith('packages/runtime/src/modules/') &&
      relRepo !== 'packages/runtime/src/modules/index.ts'
    ) {
      for (const rule of FORBIDDEN_VENDOR_PATTERNS_IN_MODULES) {
        const match = rule.regex.exec(clean);
        if (match) {
          violations.push(
            `${relRepo}: forbidden ${rule.label} (${match[0]}) inside horizontal module; move vendor dialect data to "src/harnesses/<cli>/".`
          );
        }
      }
    }
  }
}

// 9b. L4 web root cleanliness and forbidden legacy server module
try {
  const serverResourcesDir = path.join(repoRoot, 'apps/server/src/modules/resources');
  if (fs.existsSync(serverResourcesDir)) {
    violations.push(
      'apps/server/src/modules/resources: legacy mixed resources module must be removed; serve skills/MCP DTOs from modules/skills and modules/connections.'
    );
  }
  const webSrcDir = path.join(repoRoot, 'apps/web/src');
  if (fs.existsSync(webSrcDir)) {
    const allowedRootFiles = new Set(['main.tsx', 'semver.d.ts', 'vite-env.d.ts']);
    for (const entry of fs.readdirSync(webSrcDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (/\.(?:ts|tsx|css)$/.test(entry.name) && !allowedRootFiles.has(entry.name)) {
        violations.push(
          `apps/web/src/${entry.name}: apps/web/src root may only keep main.tsx, semver.d.ts, vite-env.d.ts; move panel files under panels/ or shared/.`
        );
      }
    }
  }
} catch (err) {
  violations.push(`apps/web/src: failed to verify root cleanliness (${err.message})`);
}

// 10. Locked L1 & L2 Freeze Guards (lower layers must remain 0-diff unless explicitly bumped after approved RFC)
try {
  const l1CommittedDiff = execFileSync(
    'git',
    ['diff', LOCKED_L1_COMMIT, '--', 'packages/runtime'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  const l1WorkingStatus = execFileSync(
    'git',
    ['status', '--porcelain', '--', 'packages/runtime'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  if (l1CommittedDiff.length > 0 || l1WorkingStatus.length > 0) {
    violations.push(
      `packages/runtime: unauthorized modification detected relative to locked L1 commit ${LOCKED_L1_COMMIT}. Revert packages/runtime changes and submit an explicit L1 change request first.`
    );
  }
} catch (err) {
  violations.push(`packages/runtime: failed to verify L1 freeze diff (${err.message})`);
}

try {
  const l2CommittedDiff = execFileSync(
    'git',
    ['diff', LOCKED_L2_COMMIT, '--', 'packages/agent'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  const l2WorkingStatus = execFileSync(
    'git',
    ['status', '--porcelain', '--', 'packages/agent'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  if (l2CommittedDiff.length > 0 || l2WorkingStatus.length > 0) {
    violations.push(
      `packages/agent: unauthorized modification detected relative to locked L2 commit ${LOCKED_L2_COMMIT}. Revert packages/agent changes and submit an explicit L2 change request first.`
    );
  }
} catch (err) {
  violations.push(`packages/agent: failed to verify L2 freeze diff (${err.message})`);
}

try {
  const l3CommittedDiff = execFileSync(
    'git',
    ['diff', LOCKED_L3_COMMIT, '--', 'packages/orchestration'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  const l3WorkingStatus = execFileSync(
    'git',
    ['status', '--porcelain', '--', 'packages/orchestration'],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
  if (l3CommittedDiff.length > 0 || l3WorkingStatus.length > 0) {
    violations.push(
      `packages/orchestration: unauthorized modification detected relative to locked L3 commit ${LOCKED_L3_COMMIT}. Revert packages/orchestration changes and submit an explicit L3 change request first.`
    );
  }
} catch (err) {
  violations.push(`packages/orchestration: failed to verify L3 freeze diff (${err.message})`);
}

if (violations.length > 0) {
  console.error(`[BOUNDARY_CHECK_FAILED] Found ${violations.length} architectural boundary violation(s):`);
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `[BOUNDARY_CHECK_PASS] Checked ${workspaces.length} workspace(s), ${totalFilesChecked} file(s): 0 violations.`
);

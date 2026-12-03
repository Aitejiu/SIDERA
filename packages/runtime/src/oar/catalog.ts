import { accessSync, constants as fsConstants, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { runtimeBrands } from '@botiverse/oar/brands';
import { suggestedVersions } from '@botiverse/oar/suggested-versions';

import type {
  RuntimeBrandInfo,
  RuntimeDiscoverySource,
  RuntimeLoginGuidance
} from '../contracts.js';

export const OAR_EXECUTABLE_RUNTIME_KINDS = [
  'opencode',
  'codex',
  'claude',
  'pi',
  'antigravity',
  'kimi',
  'grok',
  'qwen',
  'dsh',
  'factory',
  'qoder',
  'codebuddy',
  'devin',
  'bottega'
] as const;

export type OarRuntimeKind = (typeof OAR_EXECUTABLE_RUNTIME_KINDS)[number];

export interface OarRuntimeCatalogEntry {
  readonly kind: OarRuntimeKind;
  readonly displayName: string;
  readonly brand: RuntimeBrandInfo;
  readonly primaryCommand: string;
  readonly commands: readonly string[];
  readonly binEnvVar: string;
  readonly minVersion?: string;
  readonly suggestedMinVersion?: string;
  readonly defaultProviderId: string;
  readonly credentialScope: 'single_account' | 'per_provider';
  readonly credentialManagement: 'native' | 'external';
  readonly storeDirectoryEnv?: string;
  readonly supportsCrossCwdResume: boolean;
  readonly supportsNativeLoginCommand: boolean;
  readonly supportsIsolatedCredentialInspection: boolean;
}

export interface OarKnownDiscoveryFile {
  readonly path: string;
  readonly kind: OarRuntimeKind;
  readonly source: RuntimeDiscoverySource;
}

export interface OarVersionCheckFailure {
  readonly reasonCode: string;
  readonly requiredVersion: string;
  readonly reason: string;
}

const DESKTOP_CACHE_CAP = 3;

function normalizeBrand(kind: OarRuntimeKind): RuntimeBrandInfo {
  const raw = runtimeBrands[kind] as {
    readonly name: string;
    readonly icon: string | null;
    readonly icons?: { readonly light?: string; readonly dark?: string };
  };
  const icons =
    raw.icons?.light !== undefined && raw.icons?.dark !== undefined
      ? { light: raw.icons.light, dark: raw.icons.dark }
      : undefined;
  return Object.freeze({
    name: raw.name,
    icon: raw.icon,
    ...(icons === undefined ? {} : { icons })
  });
}

function suggestedMinFor(kind: OarRuntimeKind): string | undefined {
  return suggestedVersions.runtimes[kind]?.version;
}

function entry(
  spec: Omit<OarRuntimeCatalogEntry, 'displayName' | 'brand' | 'suggestedMinVersion'>
): OarRuntimeCatalogEntry {
  const brand = normalizeBrand(spec.kind);
  const suggestedMinVersion = suggestedMinFor(spec.kind);
  return Object.freeze({
    ...spec,
    displayName: brand.name,
    brand,
    ...(suggestedMinVersion === undefined ? {} : { suggestedMinVersion })
  });
}

const CATALOG_ENTRIES: readonly OarRuntimeCatalogEntry[] = Object.freeze([
  entry({
    kind: 'opencode',
    primaryCommand: 'opencode',
    commands: ['opencode'],
    binEnvVar: 'OAR_OPENCODE_BIN',
    minVersion: '1.18.30',
    defaultProviderId: 'opencode',
    credentialScope: 'per_provider',
    credentialManagement: 'native',
    storeDirectoryEnv: 'XDG_DATA_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: true
  }),
  entry({
    kind: 'codex',
    primaryCommand: 'codex',
    commands: ['codex'],
    binEnvVar: 'OAR_CODEX_BIN',
    defaultProviderId: 'openai',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'CODEX_HOME',
    supportsCrossCwdResume: true,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'claude',
    primaryCommand: 'claude',
    commands: ['claude'],
    binEnvVar: 'OAR_CLAUDE_BIN',
    defaultProviderId: 'anthropic',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'CLAUDE_CONFIG_DIR',
    supportsCrossCwdResume: true,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: true
  }),
  entry({
    kind: 'pi',
    primaryCommand: 'pi',
    commands: ['pi'],
    binEnvVar: 'OAR_PI_BIN',
    minVersion: '1.4.0',
    defaultProviderId: 'pi',
    credentialScope: 'per_provider',
    credentialManagement: 'native',
    storeDirectoryEnv: 'PI_CODING_AGENT_DIR',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: true
  }),
  entry({
    kind: 'antigravity',
    primaryCommand: 'agy',
    commands: ['agy'],
    binEnvVar: 'OAR_ANTIGRAVITY_BIN',
    minVersion: '1.5.0',
    defaultProviderId: 'google',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'GEMINI_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'kimi',
    primaryCommand: 'kimi',
    commands: ['kimi', 'kimi-code'],
    binEnvVar: 'OAR_KIMI_BIN',
    defaultProviderId: 'kimi',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'KIMI_CODE_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'grok',
    primaryCommand: 'grok',
    commands: ['grok'],
    binEnvVar: 'OAR_GROK_BIN',
    defaultProviderId: 'xai',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'GROK_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'qwen',
    primaryCommand: 'qwen',
    commands: ['qwen'],
    binEnvVar: 'OAR_QWEN_BIN',
    defaultProviderId: 'qwen',
    credentialScope: 'per_provider',
    credentialManagement: 'native',
    storeDirectoryEnv: 'QWEN_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'dsh',
    primaryCommand: 'dsh',
    commands: ['dsh'],
    binEnvVar: 'OAR_DSH_BIN',
    minVersion: '0.2.1-rc.5',
    defaultProviderId: 'deepseek',
    credentialScope: 'single_account',
    credentialManagement: 'external',
    storeDirectoryEnv: 'DSH_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: false,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'factory',
    primaryCommand: 'droid',
    commands: ['droid'],
    binEnvVar: 'OAR_FACTORY_BIN',
    defaultProviderId: 'factory',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'FACTORY_HOME_OVERRIDE',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'qoder',
    primaryCommand: 'qodercli',
    commands: ['qodercli'],
    binEnvVar: 'OAR_QODER_BIN',
    minVersion: '1.1.78',
    defaultProviderId: 'qoder',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'QODER_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'codebuddy',
    primaryCommand: 'codebuddy',
    commands: ['codebuddy'],
    binEnvVar: 'OAR_CODEBUDDY_BIN',
    defaultProviderId: 'codebuddy',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'CODEBUDDY_CONFIG_DIR',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'devin',
    primaryCommand: 'devin',
    commands: ['devin'],
    binEnvVar: 'OAR_DEVIN_BIN',
    defaultProviderId: 'devin',
    credentialScope: 'single_account',
    credentialManagement: 'native',
    storeDirectoryEnv: 'XDG_DATA_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: true,
    supportsIsolatedCredentialInspection: false
  }),
  entry({
    kind: 'bottega',
    primaryCommand: 'bottega',
    commands: ['bottega'],
    binEnvVar: 'OAR_BOTTEGA_BIN',
    minVersion: '0.3.0',
    defaultProviderId: 'bottega',
    credentialScope: 'per_provider',
    credentialManagement: 'external',
    storeDirectoryEnv: 'BOTTEGA_HOME',
    supportsCrossCwdResume: false,
    supportsNativeLoginCommand: false,
    supportsIsolatedCredentialInspection: true
  })
]);

const CATALOG_BY_KIND = new Map<string, OarRuntimeCatalogEntry>(
  CATALOG_ENTRIES.map((item) => [item.kind, item])
);

const COMMAND_TO_KIND = new Map<string, OarRuntimeKind>(
  CATALOG_ENTRIES.flatMap((item) => item.commands.map((command) => [command, item.kind] as const))
);

export function listOarRuntimeCatalog(): readonly OarRuntimeCatalogEntry[] {
  return CATALOG_ENTRIES;
}

export function isOarRuntimeKind(kind: string): kind is OarRuntimeKind {
  return CATALOG_BY_KIND.has(kind);
}

export function getOarRuntimeCatalogEntry(kind: string): OarRuntimeCatalogEntry | undefined {
  return CATALOG_BY_KIND.get(kind);
}

export function oarRuntimeKindForCommand(command: string): OarRuntimeKind | undefined {
  return COMMAND_TO_KIND.get(command);
}

export function stripLeadingV(version: string): string {
  return version.trim().replace(/^v/i, '');
}

export function normalizeRuntimeVersion(raw: string): string | undefined {
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\b/.exec(raw.trim());
  return match ? `v${match[1]}` : undefined;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(version.trim());
  if (!match) return null;
  const prerelease =
    match[4]?.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part)) ?? [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease
  };
}

export function compareSemver(left: string, right: string): number | null {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const count = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const leftId = a.prerelease[index]!;
    const rightId = b.prerelease[index]!;
    if (leftId === rightId) continue;
    if (typeof leftId === 'number' && typeof rightId === 'number') return leftId - rightId;
    if (typeof leftId === 'number') return -1;
    if (typeof rightId === 'number') return 1;
    return leftId < rightId ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/**
 * Evaluates OAR's documented minimum version floor for a given runtime kind.
 * Returns null when the version is supported by OAR.
 */
export function evaluateOarVersionFloor(
  kind: OarRuntimeKind,
  version: string | undefined
): OarVersionCheckFailure | null {
  if (version === undefined) return null;
  const parsed = parseSemver(version);
  if (!parsed) {
    return {
      reasonCode: `${kind}_version_unsupported`,
      requiredVersion: getOarRuntimeCatalogEntry(kind)?.minVersion ?? 'semver',
      reason: `Runtime '${kind}' reported an unreadable version '${version}'.`
    };
  }
  switch (kind) {
    case 'opencode': {
      const required = '>=1.18.30 <2.0.0 || >=2.0.27 <3.0.0';
      const v1Ok = parsed.major === 1 && (compareSemver(version, '1.18.30') ?? -1) >= 0;
      const v2Ok = parsed.major === 2 && (compareSemver(version, '2.0.27') ?? -1) >= 0;
      if (v1Ok || v2Ok) return null;
      return {
        reasonCode: 'opencode_version_unsupported',
        requiredVersion: required,
        reason: `OpenCode requires ${required}; found ${version}.`
      };
    }
    case 'pi': {
      const ok = parsed.prerelease.length === 0 && (compareSemver(version, '1.4.0') ?? -1) >= 0;
      return ok
        ? null
        : {
            reasonCode: 'pi_version_unsupported',
            requiredVersion: '1.4.0',
            reason: `Pi RPC requires stable version 1.4.0 or later; found ${version}.`
          };
    }
    case 'antigravity': {
      const ok = parsed.prerelease.length === 0 && (compareSemver(version, '1.5.0') ?? -1) >= 0;
      return ok
        ? null
        : {
            reasonCode: 'antigravity_version_unsupported',
            requiredVersion: '1.5.0',
            reason: `Antigravity CLI requires stable version 1.5.0 or later; found ${version}.`
          };
    }
    case 'dsh': {
      const ok = (compareSemver(version, '0.2.1-rc.5') ?? -1) >= 0;
      return ok
        ? null
        : {
            reasonCode: 'dsh_version_unsupported',
            requiredVersion: '0.2.1-rc.5',
            reason: `DSH requires version 0.2.1-rc.5 or later; found ${version}.`
          };
    }
    case 'qoder': {
      const ok = parsed.prerelease.length === 0 && (compareSemver(version, '1.1.78') ?? -1) >= 0;
      return ok
        ? null
        : {
            reasonCode: 'qoder_version_unsupported',
            requiredVersion: '1.1.78',
            reason: `Qoder CLI requires stable version 1.1.78 or later; found ${version}.`
          };
    }
    case 'bottega': {
      const ok = (compareSemver(version, '0.3.0') ?? -1) >= 0;
      return ok
        ? null
        : {
            reasonCode: 'bottega_version_unsupported',
            requiredVersion: '0.3.0',
            reason: `Bottega requires version 0.3.0 or later; found ${version}.`
          };
    }
    default:
      return null;
  }
}

export function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildOarLoginGuidance(options: {
  readonly kind: OarRuntimeKind;
  readonly executablePath: string;
  readonly providerId?: string;
  readonly envPrefix?: Readonly<Record<string, string>>;
}): RuntimeLoginGuidance | undefined {
  const catalog = getOarRuntimeCatalogEntry(options.kind);
  if (!catalog || !catalog.supportsNativeLoginCommand) return undefined;

  const provider = options.providerId?.trim() || undefined;
  let argv: readonly string[];
  let displayArgv: readonly string[];
  let hint: string | undefined;

  switch (options.kind) {
    case 'opencode':
    case 'claude':
    case 'devin':
      argv = ['auth', 'login'];
      displayArgv = ['auth', 'login'];
      break;
    case 'codex':
    case 'kimi':
    case 'qoder':
      argv = ['login'];
      displayArgv = ['login'];
      break;
    case 'pi':
      if (provider !== undefined) {
        argv = ['auth', 'login', provider];
        displayArgv = ['auth', 'login', quoteShellArg(provider)];
      } else {
        argv = [];
        displayArgv = [];
        hint = 'Start Pi and run /login to sign in to a provider.';
      }
      break;
    case 'antigravity':
      argv = ['acp', '--login'];
      displayArgv = ['acp', '--login'];
      break;
    case 'grok':
      argv = ['login', '--device-auth'];
      displayArgv = ['login', '--device-auth'];
      break;
    case 'qwen':
      argv = [];
      displayArgv = [];
      hint = 'Launch Qwen Code to select or configure a provider, or set a provider API key environment variable.';
      break;
    case 'factory':
      argv = [];
      displayArgv = [];
      hint = 'Launch Factory Droid interactively to complete sign-in, or set FACTORY_API_KEY.';
      break;
    case 'codebuddy':
      argv = [];
      displayArgv = [];
      hint = 'Launch CodeBuddy Code interactively to sign in, or set CODEBUDDY_AUTH_TOKEN.';
      break;
    default:
      return undefined;
  }

  const envParts = Object.entries(options.envPrefix ?? {})
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}=${quoteShellArg(value)}`);
  const commandParts = [quoteShellArg(options.executablePath), ...displayArgv];
  const display = [...envParts, ...commandParts].join(' ');

  return {
    executablePath: options.executablePath,
    argv,
    display,
    ...(hint === undefined ? {} : { hint })
  };
}

function readSubdirectories(directory: string): readonly string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((item) => item.isDirectory() && !item.name.startsWith('.'))
      .map((item) => item.name);
  } catch {
    return [];
  }
}

function executableMtime(filePath: string): number | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    accessSync(filePath, fsConstants.X_OK);
    return info.mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Passive filesystem scan of macOS Claude Desktop's versioned CLI cache.
 * Performs stat/access only and never executes any binary.
 */
function discoverClaudeDesktopBundles(home: string): readonly string[] {
  const root = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
  const found: Array<{ readonly file: string; readonly version: string; readonly mtime: number }> =
    [];
  for (const version of readSubdirectories(root)) {
    if (parseSemver(version) === null) continue;
    for (const build of readSubdirectories(path.join(root, version))) {
      const file = path.join(root, version, build, 'claude.app', 'Contents', 'MacOS', 'claude');
      const mtime = executableMtime(file);
      if (mtime !== null) found.push({ file, version, mtime });
    }
  }
  found.sort((left, right) => {
    const versionOrder = compareSemver(right.version, left.version) ?? 0;
    if (versionOrder !== 0) return versionOrder;
    if (right.mtime !== left.mtime) return right.mtime - left.mtime;
    return left.file.localeCompare(right.file, 'en');
  });
  return found.slice(0, DESKTOP_CACHE_CAP).map((item) => item.file);
}

/**
 * Passive known-file locations for all 14 OAR CLI runtimes, derived from
 * upstream OAR installation candidate paths. Never executes any binary.
 */
export function defaultOarKnownFiles(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv = process.env
): readonly OarKnownDiscoveryFile[] {
  const files: OarKnownDiscoveryFile[] = [
    { path: path.join(home, '.opencode', 'bin', 'opencode'), kind: 'opencode', source: 'known_location' },
    { path: path.join(home, '.codex', 'bin', 'codex'), kind: 'codex', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'codex'), kind: 'codex', source: 'known_location' },
    { path: path.join(home, '.claude', 'local', 'claude'), kind: 'claude', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'claude'), kind: 'claude', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'pi'), kind: 'pi', source: 'known_location' },
    { path: path.join(home, '.pi', 'agent', 'install', 'pi'), kind: 'pi', source: 'known_location' },
    { path: path.join(home, '.pi', 'agent', 'install', 'bin', 'pi'), kind: 'pi', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'agy'), kind: 'antigravity', source: 'known_location' },
    { path: path.join(home, '.kimi-code', 'bin', 'kimi'), kind: 'kimi', source: 'known_location' },
    { path: path.join(home, '.grok', 'bin', 'grok'), kind: 'grok', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'qwen'), kind: 'qwen', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'dsh'), kind: 'dsh', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'droid'), kind: 'factory', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'qodercli'), kind: 'qoder', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'codebuddy'), kind: 'codebuddy', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'devin'), kind: 'devin', source: 'known_location' },
    { path: path.join(home, '.local', 'bin', 'bottega'), kind: 'bottega', source: 'known_location' }
  ];

  const codexInstallDir = env.CODEX_INSTALL_DIR?.trim();
  if (codexInstallDir && path.isAbsolute(codexInstallDir)) {
    files.push({
      path: path.join(codexInstallDir, 'codex'),
      kind: 'codex',
      source: 'known_location'
    });
  }
  const kimiInstallDir = env.KIMI_INSTALL_DIR?.trim();
  if (kimiInstallDir && path.isAbsolute(kimiInstallDir)) {
    files.push({
      path: path.join(kimiInstallDir, 'bin', 'kimi'),
      kind: 'kimi',
      source: 'known_location'
    });
  }
  const grokBinDir = env.GROK_BIN_DIR?.trim();
  if (grokBinDir && path.isAbsolute(grokBinDir)) {
    files.push({
      path: path.join(grokBinDir, 'grok'),
      kind: 'grok',
      source: 'known_location'
    });
  }
  const grokHome = env.GROK_HOME?.trim();
  if (grokHome && path.isAbsolute(grokHome)) {
    files.push({
      path: path.join(grokHome, 'bin', 'grok'),
      kind: 'grok',
      source: 'known_location'
    });
  }
  const qwenBinDir = env.QWEN_INSTALL_BIN_DIR?.trim();
  if (qwenBinDir && path.isAbsolute(qwenBinDir)) {
    files.push({
      path: path.join(qwenBinDir, 'qwen'),
      kind: 'qwen',
      source: 'known_location'
    });
  }
  const qwenRoot = env.QWEN_INSTALL_ROOT?.trim();
  if (qwenRoot && path.isAbsolute(qwenRoot)) {
    files.push({
      path: path.join(qwenRoot, 'bin', 'qwen'),
      kind: 'qwen',
      source: 'known_location'
    });
  }
  const piAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (piAgentDir && path.isAbsolute(piAgentDir)) {
    files.push(
      { path: path.join(piAgentDir, 'install', 'pi'), kind: 'pi', source: 'known_location' },
      { path: path.join(piAgentDir, 'install', 'bin', 'pi'), kind: 'pi', source: 'known_location' }
    );
  }

  if (platform === 'darwin') {
    const codexBundles = [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex')
    ];
    for (const value of codexBundles) {
      files.push({ path: value, kind: 'codex', source: 'mac_app_bundle' });
    }
    for (const value of discoverClaudeDesktopBundles(home)) {
      files.push({ path: value, kind: 'claude', source: 'mac_app_bundle' });
    }
  }

  return files;
}

import os from 'node:os';
import path from 'node:path';

import { RuntimeModuleError } from '../errors.js';
import { withTrustedNodePath } from '../host-node-path.js';
import { getOarRuntimeCatalogEntry, type OarRuntimeKind } from './catalog.js';

export interface OarRuntimeEnvironmentOptions {
  readonly nativeDataDirectory?: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly homeDirectory?: string;
  readonly pathEnvironment?: string;
  readonly tmpDirectory?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

export interface ResolvedOarRuntimeEnvironment {
  readonly home: string;
  /** Controlled overlay passed to OAR subprocess runtime queries. */
  readonly env: Record<string, string>;
  /**
   * Dedicated overlay for host-process HTTP `accountUsage` runtimes (`factory`, `kimi`).
   * Omits synthesized loopback `NO_PROXY` and leaves unoverridden host HTTP/TLS keys
   * unset so `toOarEnv` preserves `process.env` parity while forwarding explicit
   * `runtimeEnvironmentOverrides` (mapping empty-string clears to `null`).
   */
  readonly accountUsageEnv?: Record<string, string | null>;
  /** Minimal non-secret environment for host login launch plans. */
  readonly loginEnv: Record<string, string>;
  readonly storeEnvName?: string;
  readonly storeDirectory?: string;
  readonly storeCheckMode: 'opencode_db' | 'directory' | 'none';
  readonly opencodeDbUnsupported?: boolean;
  readonly claudeEnvAuthPresent?: boolean;
}

const CLAUDE_AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN'
] as const;

const STANDARD_PROXY_URL_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy'
] as const;

const STANDARD_NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'] as const;

const STANDARD_PROXY_ENV_KEYS = [
  ...STANDARD_PROXY_URL_ENV_KEYS,
  ...STANDARD_NO_PROXY_ENV_KEYS
] as const;

export const OAR_HOST_HTTP_ENV_KEYS = [
  ...STANDARD_PROXY_ENV_KEYS,
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_TLS_REJECT_UNAUTHORIZED'
] as const;

const OAR_HOST_HTTP_ENV_KEY_SET = new Set<string>(OAR_HOST_HTTP_ENV_KEYS);

export function isOarHostHttpEnvKey(key: string): boolean {
  if (process.platform === 'win32') {
    const upper = key.toUpperCase();
    return OAR_HOST_HTTP_ENV_KEYS.some((entry) => entry.toUpperCase() === upper);
  }
  return OAR_HOST_HTTP_ENV_KEY_SET.has(key);
}

const LOOPBACK_NO_PROXY_ENTRIES = ['localhost', '127.0.0.1', '::1'] as const;

function ensureLoopbackNoProxy(raw: string | undefined): string {
  const entries: string[] = [];
  const seen = new Set<string>();
  if (raw !== undefined) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed === '') continue;
      const normalized = trimmed.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push(trimmed);
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY_ENTRIES) {
    if (!seen.has(loopback)) {
      seen.add(loopback);
      entries.push(loopback);
    }
  }
  return entries.join(',');
}

/**
 * Safely forwards the 8 standard proxy variables from `hostEnv` into the
 * internal OAR execution environment (`resolvedEnv.env`), honoring overrides and
 * empty-string clearing in `mergedExtra`. When any proxy URL variable is active,
 * ensures both `NO_PROXY` and `no_proxy` include loopback addresses so internal
 * local HTTP / MCP services (`127.0.0.1`, `localhost`, `::1`) never route
 * through external proxies. Never touches `loginEnv`.
 */
function applyOarProxyEnvironment(
  env: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv,
  mergedExtra: Readonly<Record<string, string>>
): void {
  for (const key of STANDARD_PROXY_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(mergedExtra, key)) {
      const override = mergedExtra[key]?.trim() ?? '';
      if (override === '') {
        delete env[key];
      } else {
        env[key] = override;
      }
    } else {
      const inherited = hostEnv[key]?.trim() ?? '';
      if (inherited !== '') {
        env[key] = inherited;
      }
    }
  }

  const hasActiveProxy = STANDARD_PROXY_URL_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === 'string' && value !== '';
  });
  if (!hasActiveProxy) return;

  const upperCleared =
    Object.prototype.hasOwnProperty.call(mergedExtra, 'NO_PROXY') &&
    (mergedExtra.NO_PROXY?.trim() ?? '') === '';
  const lowerCleared =
    Object.prototype.hasOwnProperty.call(mergedExtra, 'no_proxy') &&
    (mergedExtra.no_proxy?.trim() ?? '') === '';

  const existingUpper = env.NO_PROXY;
  const existingLower = env.no_proxy;
  env.NO_PROXY = ensureLoopbackNoProxy(
    existingUpper ?? (upperCleared ? undefined : existingLower)
  );
  env.no_proxy = ensureLoopbackNoProxy(
    existingLower ?? (lowerCleared ? undefined : existingUpper)
  );
}

/**
 * The XDG_DATA_HOME root OpenCode consumes, not its `opencode` child.
 */
export function defaultNativeDataDirectory(
  env: NodeJS.ProcessEnv = process.env,
  _platform: NodeJS.Platform = process.platform,
  home: string = os.homedir()
): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg !== undefined && xdg !== '' && path.isAbsolute(xdg)) {
    return xdg;
  }
  return path.join(home, '.local', 'share');
}

export function defaultXdgConfigHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg !== undefined && xdg !== '' && path.isAbsolute(xdg)) {
    return xdg;
  }
  return path.join(home, '.config');
}

/**
 * Returns the OpenCode SQLite ledger path under `dataRoot`, or `undefined`
 * when any non-empty `OPENCODE_DB` override is set in `env`.
 */
export function nativeDatabasePath(
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const override = env.OPENCODE_DB?.trim();
  if (override !== undefined && override !== '') {
    return undefined;
  }
  return path.join(dataRoot, 'opencode', 'opencode.db');
}

export function defaultCodexHome(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.codex');
}

export function defaultClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (configured !== undefined && configured !== '' && path.isAbsolute(configured)) {
    return configured;
  }
  return path.join(home, '.claude');
}

/**
 * Resolves the selected Pi profile without falling back to another profile.
 * Absolute paths and explicit home prefixes are accepted; ordinary relative
 * paths are rejected with `pi_agent_dir_relative`.
 */
export function resolvePiAgentDirectory(
  configured: string,
  home: string = os.homedir()
): string {
  const value = configured.trim();
  if (value === '') return path.join(home, '.pi', 'agent');
  if (path.isAbsolute(value)) return path.normalize(value);
  for (const prefix of ['~/', '$HOME/', '${HOME}/'] as const) {
    if (value.startsWith(prefix)) {
      const relative = value.slice(prefix.length);
      if (relative === '' || path.isAbsolute(relative)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'PI_CODING_AGENT_DIR does not name a profile under the home directory.',
          'pi_agent_dir_invalid'
        );
      }
      return path.join(home, relative);
    }
  }
  throw new RuntimeModuleError(
    'runtime_unavailable',
    'PI_CODING_AGENT_DIR must be absolute or start with ~/; a relative path is not resolved and will never fall back to another Pi profile.',
    'pi_agent_dir_relative'
  );
}

function legacyExtraForKind(
  kind: OarRuntimeKind,
  options: OarRuntimeEnvironmentOptions
): Readonly<Record<string, string>> | undefined {
  if (kind === 'codex') return options.codexEnvironment;
  if (kind === 'claude') return options.claudeEnvironment;
  if (kind === 'pi') return options.piEnvironment;
  return undefined;
}

export function resolveOarRuntimeEnvironment(
  kind: OarRuntimeKind,
  options: OarRuntimeEnvironmentOptions = {}
): ResolvedOarRuntimeEnvironment {
  const hostEnv = options.hostEnv ?? process.env;
  const legacyExtra = legacyExtraForKind(kind, options);
  const genericExtra = options.runtimeEnvironmentOverrides?.[kind];
  const mergedExtra: Record<string, string> = {
    ...(legacyExtra ?? {}),
    ...(genericExtra ?? {})
  };

  const home =
    options.homeDirectory ??
    mergedExtra.HOME ??
    (hostEnv.HOME !== undefined && hostEnv.HOME !== '' ? hostEnv.HOME : os.homedir());
  const tmpDir = options.tmpDirectory ?? mergedExtra.TMPDIR ?? hostEnv.TMPDIR ?? os.tmpdir();
  const pathEnv = withTrustedNodePath(options.pathEnvironment ?? mergedExtra.PATH ?? hostEnv.PATH);

  const baseEnv: Record<string, string> = {
    PATH: pathEnv,
    HOME: home,
    TMPDIR: tmpDir,
    LANG: 'C',
    LC_ALL: 'C'
  };
  const env: Record<string, string> = { ...baseEnv, ...mergedExtra, PATH: pathEnv, HOME: home, TMPDIR: tmpDir };
  applyOarProxyEnvironment(env, hostEnv, mergedExtra);
  // Strict non-secret allowlist for public login plans: base runtime keys plus
  // the explicit runtime state directory variable only. Host overrides (which
  // may carry provider API keys/tokens such as COPILOT_GITHUB_TOKEN or
  // HF_TOKEN) and proxy URLs (which may embed user:pass credentials) are never
  // copied into `loginEnv`.
  const loginEnv: Record<string, string> = { ...baseEnv };

  if (kind === 'opencode') {
    const dataDir =
      options.nativeDataDirectory ??
      mergedExtra.XDG_DATA_HOME ??
      defaultNativeDataDirectory(hostEnv, process.platform, home);
    const dbCheckEnv: NodeJS.ProcessEnv = {
      ...hostEnv,
      ...(mergedExtra.OPENCODE_DB === undefined ? {} : { OPENCODE_DB: mergedExtra.OPENCODE_DB })
    };
    const opencodeDbUnsupported = nativeDatabasePath(dataDir, dbCheckEnv) === undefined;
    env.XDG_DATA_HOME = dataDir;
    loginEnv.XDG_DATA_HOME = dataDir;
    return {
      home,
      env,
      loginEnv,
      storeEnvName: 'XDG_DATA_HOME',
      storeDirectory: dataDir,
      storeCheckMode: 'opencode_db',
      ...(opencodeDbUnsupported ? { opencodeDbUnsupported: true } : {})
    };
  }

  if (kind === 'codex') {
    const codexHome =
      options.codexHomeDirectory ?? mergedExtra.CODEX_HOME ?? defaultCodexHome(hostEnv, home);
    if (!path.isAbsolute(codexHome)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'CODEX_HOME must be an absolute path for native status.',
        'codex_home_invalid'
      );
    }
    env.CODEX_HOME = codexHome;
    loginEnv.CODEX_HOME = codexHome;
    return {
      home,
      env,
      loginEnv,
      storeEnvName: 'CODEX_HOME',
      storeDirectory: codexHome,
      storeCheckMode: 'directory'
    };
  }

  if (kind === 'claude') {
    const configDir =
      options.claudeConfigDirectory ??
      mergedExtra.CLAUDE_CONFIG_DIR ??
      defaultClaudeConfigDir(hostEnv, home);
    if (!path.isAbsolute(configDir)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'CLAUDE_CONFIG_DIR must be an absolute path for native status.',
        'claude_config_dir_invalid'
      );
    }
    env.CLAUDE_CONFIG_DIR = configDir;
    loginEnv.CLAUDE_CONFIG_DIR = configDir;
    const claudeEnvAuthPresent = CLAUDE_AUTH_ENV_KEYS.some(
      (key) => typeof mergedExtra[key] === 'string' && mergedExtra[key].trim() !== ''
    );
    return {
      home,
      env,
      loginEnv,
      storeEnvName: 'CLAUDE_CONFIG_DIR',
      storeDirectory: configDir,
      storeCheckMode: 'directory',
      claudeEnvAuthPresent
    };
  }

  if (kind === 'pi') {
    const configured =
      options.piAgentDirectory ?? mergedExtra.PI_CODING_AGENT_DIR ?? hostEnv.PI_CODING_AGENT_DIR;
    const agentDir =
      configured === undefined || configured.trim() === ''
        ? path.join(home, '.pi', 'agent')
        : resolvePiAgentDirectory(configured, home);
    env.PI_CODING_AGENT_DIR = agentDir;
    env.OAR_PI_AGENT_DIR = agentDir;
    loginEnv.PI_CODING_AGENT_DIR = agentDir;
    return {
      home,
      env,
      loginEnv,
      storeEnvName: 'PI_CODING_AGENT_DIR',
      storeDirectory: agentDir,
      storeCheckMode: 'directory'
    };
  }

  const catalog = getOarRuntimeCatalogEntry(kind);
  const storeEnvName = catalog?.storeDirectoryEnv;
  const configuredStore =
    storeEnvName !== undefined ? mergedExtra[storeEnvName]?.trim() || undefined : undefined;
  if (storeEnvName !== undefined && configuredStore !== undefined) {
    env[storeEnvName] = configuredStore;
    loginEnv[storeEnvName] = configuredStore;
  }

  let accountUsageEnv: Record<string, string | null> | undefined;
  if (kind === 'factory' || kind === 'kimi') {
    accountUsageEnv = { ...baseEnv, ...mergedExtra, PATH: pathEnv, HOME: home, TMPDIR: tmpDir };
    for (const key of Object.keys(mergedExtra)) {
      if (isOarHostHttpEnvKey(key)) {
        const override = mergedExtra[key];
        if (override !== undefined) {
          accountUsageEnv[key] = override === '' ? null : override;
        }
      }
    }
    if (storeEnvName !== undefined && configuredStore !== undefined) {
      accountUsageEnv[storeEnvName] = configuredStore;
    }
  }

  return {
    home,
    env,
    ...(accountUsageEnv === undefined ? {} : { accountUsageEnv }),
    loginEnv,
    ...(storeEnvName === undefined ? {} : { storeEnvName }),
    ...(configuredStore === undefined ? {} : { storeDirectory: configuredStore }),
    storeCheckMode: 'none'
  };
}

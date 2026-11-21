import { execFile } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  RuntimeDiscoveryAdapter,
  RuntimeDiscoveryAdapterStatus,
  RuntimeDiscoveryCandidate,
  RuntimeDiscoveryResult,
  RuntimeDiscoveryService,
  RuntimeDiscoverySource,
  RuntimeInstallation
} from './contracts.js';

const execFileAsync = promisify(execFile);

const RUNTIME_COMMANDS = [
  { kind: 'opencode', command: 'opencode' },
  { kind: 'codex', command: 'codex' },
  { kind: 'claude', command: 'claude' },
  { kind: 'pi', command: 'pi' }
] as const;

const KIND_ORDER = new Map<string, number>(
  RUNTIME_COMMANDS.map((item, index) => [item.kind, index])
);
const SUPPORTED_LOGIN_SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh']);
const LOGIN_SHELL_CACHE_TTL_MS = 30_000;
const LOGIN_SHELL_TIMEOUT_MS = 2_500;
const LOGIN_SHELL_MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_PATH_ENTRIES = 64;

export interface RuntimeLoginShellResult {
  readonly paths: Readonly<Record<string, string>>;
  readonly failed?: boolean;
  readonly attempted?: boolean;
}

export type RuntimeLoginShellResolver = (
  names: readonly string[]
) => Promise<RuntimeLoginShellResult>;

export interface RuntimeKnownFileCandidate {
  readonly path: string;
  readonly kind: string;
  readonly source: RuntimeDiscoverySource;
}

export interface LocalRuntimeDiscoveryOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
  readonly projectDirectory?: string;
  readonly knownLocations?: readonly string[];
  readonly knownFiles?: readonly RuntimeKnownFileCandidate[];
  readonly loginShellResolver?: RuntimeLoginShellResolver;
  readonly loginShellCacheTtlMs?: number;
  readonly loginShellTimeoutMs?: number;
  readonly loginShellMaxOutputBytes?: number;
  readonly registeredInstallations?: () => readonly RuntimeInstallation[];
  readonly now?: () => string;
}

interface ObservedCandidate {
  readonly kind: string;
  readonly executablePath: string;
  readonly observedPath: string;
  readonly source: RuntimeDiscoverySource;
}

interface CachedLoginShellResult {
  readonly key: string;
  readonly at: number;
  readonly value: RuntimeLoginShellResult;
}

function adapterFor(kind: string): RuntimeDiscoveryAdapter {
  const available = kind === 'opencode' || kind === 'codex' || kind === 'claude' || kind === 'pi';
  const status: RuntimeDiscoveryAdapterStatus = available ? 'available' : 'not_implemented';
  return {
    status,
    reasonCode: available ? `${kind}_adapter` : 'adapter_not_implemented'
  };
}

async function realpathOrUndefined(value: string): Promise<string | undefined> {
  try {
    return await fs.realpath(value);
  } catch {
    return undefined;
  }
}

async function isExecutableFile(value: string): Promise<boolean> {
  try {
    const info = await fs.stat(value);
    if (!info.isFile()) return false;
    await fs.access(value, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function uniqueAbsolutePaths(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!path.isAbsolute(value) || value.trim() === '') continue;
    const normalized = path.normalize(value);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function defaultKnownLocations(platform: NodeJS.Platform, home: string): readonly string[] {
  const platformLocations =
    platform === 'darwin'
      ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
      : ['/usr/local/bin', '/usr/bin', '/bin', '/home/linuxbrew/.linuxbrew/bin'];
  return uniqueAbsolutePaths([
    ...platformLocations,
    path.join(home, '.local', 'bin'),
    path.join(home, '.opencode', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.dirname(process.execPath)
  ]);
}

function defaultKnownFiles(
  platform: NodeJS.Platform,
  home: string
): readonly RuntimeKnownFileCandidate[] {
  const files: RuntimeKnownFileCandidate[] = [
    { path: path.join(home, '.claude', 'local', 'claude'), kind: 'claude', source: 'known_location' },
    { path: path.join(home, '.codex', 'bin', 'codex'), kind: 'codex', source: 'known_location' }
  ];
  if (platform === 'darwin') {
    const bundlePaths = [
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex',
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
      path.join(home, 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex'),
      path.join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex')
    ];
    for (const value of bundlePaths) {
      files.push({ path: value, kind: 'codex', source: 'mac_app_bundle' });
    }
  }
  return files;
}

function loginShellScript(names: readonly string[]): string {
  return [
    `for n in ${names.join(' ')}; do`,
    '  unalias "$n" 2>/dev/null',
    '  unset -f "$n" 2>/dev/null',
    '  p=$(command -v "$n" 2>/dev/null) || continue',
    '  case "$p" in /*) ;; *) continue ;; esac',
    '  d=$(dirname "$p") && f=$(basename "$p") && c=$(cd "$d" 2>/dev/null && pwd -P) || continue',
    '  printf "%s\\t%s\\n" "$n" "$c/$f"',
    'done'
  ].join('\n');
}

function minimalShellEnvironment(
  env: NodeJS.ProcessEnv,
  home: string
): Readonly<Record<string, string>> {
  const result: Record<string, string> = { HOME: home };
  for (const key of ['PATH', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'LC_ALL'] as const) {
    const value = env[key];
    if (value !== undefined && value !== '') result[key] = value;
  }
  return result;
}

function defaultLoginShellResolver(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
}): RuntimeLoginShellResolver {
  return async (names) => {
    if (names.length === 0) return { paths: {}, attempted: false };
    const shell = options.env.SHELL?.trim() ?? '';
    if (shell === '' || !path.isAbsolute(shell) || !SUPPORTED_LOGIN_SHELLS.has(path.basename(shell))) {
      return { paths: {}, attempted: false };
    }
    try {
      const { stdout } = await execFileAsync(shell, ['-ilc', loginShellScript(names)], {
        timeout: options.timeoutMs,
        maxBuffer: options.maxOutputBytes,
        windowsHide: true,
        env: minimalShellEnvironment(options.env, options.homeDirectory)
      });
      const paths: Record<string, string> = {};
      for (const line of stdout.split('\n')) {
        const [name, value] = line.split('\t', 2);
        if (name === undefined || value === undefined) continue;
        const normalizedName = name.trim();
        const normalizedPath = value.trim();
        if (!names.includes(normalizedName) || !path.isAbsolute(normalizedPath)) continue;
        paths[normalizedName] = normalizedPath;
      }
      return { paths, attempted: true };
    } catch {
      // A shell that cannot run is an observation limit, not a reason to hide
      // the file candidates already collected by the caller.
      return { paths: {}, failed: true, attempted: true };
    }
  };
}

/**
 * Cheap, read-only discovery of locally installed runtime executables.
 *
 * It never runs a found binary, reads a profile, reads an auth store, opens a
 * Session, or calls a provider. A version is null unless a future caller
 * explicitly verifies one; registration remains the separate explicit probe.
 */
export class LocalRuntimeDiscovery implements RuntimeDiscoveryService {
  readonly #homeDirectory: string;
  readonly #projectCandidate: string;
  readonly #projectExplicit: boolean;
  readonly #pathEntries: readonly string[];
  readonly #knownLocations: readonly string[];
  readonly #knownFiles: readonly RuntimeKnownFileCandidate[];
  readonly #loginShellResolver: RuntimeLoginShellResolver;
  readonly #loginShellCacheTtlMs: number;
  readonly #registeredInstallations: () => readonly RuntimeInstallation[];
  readonly #now: () => string;
  #loginShellCache: CachedLoginShellResult | undefined;

  constructor(options: LocalRuntimeDiscoveryOptions = {}) {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    const home =
      options.homeDirectory ??
      (env.HOME !== undefined && path.isAbsolute(env.HOME) ? env.HOME : os.homedir());
    const projectDirectory = options.projectDirectory ?? process.cwd();
    this.#homeDirectory = home;
    this.#projectCandidate = path.resolve(projectDirectory);
    this.#projectExplicit = options.projectDirectory !== undefined;
    this.#pathEntries = (env.PATH ?? '')
      .split(path.delimiter)
      .filter((entry) => entry !== '' && path.isAbsolute(entry))
      .slice(0, MAX_PATH_ENTRIES)
      .map((entry) => path.normalize(entry));
    this.#knownLocations =
      options.knownLocations ?? defaultKnownLocations(platform, home);
    this.#knownFiles = options.knownFiles ?? defaultKnownFiles(platform, home);
    const timeoutMs = options.loginShellTimeoutMs ?? LOGIN_SHELL_TIMEOUT_MS;
    const maxOutputBytes =
      options.loginShellMaxOutputBytes ?? LOGIN_SHELL_MAX_OUTPUT_BYTES;
    this.#loginShellResolver =
      options.loginShellResolver ??
      defaultLoginShellResolver({
        env,
        homeDirectory: home,
        timeoutMs,
        maxOutputBytes
      });
    this.#loginShellCacheTtlMs = options.loginShellCacheTtlMs ?? LOGIN_SHELL_CACHE_TTL_MS;
    this.#registeredInstallations = options.registeredInstallations ?? (() => []);
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async discover(): Promise<RuntimeDiscoveryResult> {
    const homeRoot = (await realpathOrUndefined(this.#homeDirectory)) ?? this.#homeDirectory;
    const candidateProject =
      (await realpathOrUndefined(this.#projectCandidate)) ?? this.#projectCandidate;
    // A launch directory is not automatically a project. Only an explicit
    // project boundary or a real project marker may exclude candidates; HOME
    // and the filesystem root are never project boundaries.
    const projectRoot =
      candidateProject !== homeRoot &&
      candidateProject !== path.parse(candidateProject).root &&
      (this.#projectExplicit || (await this.#looksLikeProject(candidateProject)))
        ? candidateProject
        : undefined;
    const insideProject = (candidate: string): boolean =>
      projectRoot !== undefined &&
      (candidate === projectRoot || candidate.startsWith(`${projectRoot}${path.sep}`));

    const found = new Map<string, ObservedCandidate>();
    const addCandidate = async (
      kind: string,
      observedPath: string,
      source: RuntimeDiscoverySource
    ): Promise<void> => {
      if (!(await isExecutableFile(observedPath))) return;
      const canonical = await realpathOrUndefined(observedPath);
      if (canonical === undefined || insideProject(canonical)) return;
      const key = `${kind}\0${canonical}`;
      if (found.has(key)) return;
      found.set(key, {
        kind,
        executablePath: canonical,
        observedPath: path.normalize(observedPath),
        source
      });
    };

    for (const directory of this.#pathEntries) {
      for (const runtime of RUNTIME_COMMANDS) {
        await addCandidate(runtime.kind, path.join(directory, runtime.command), 'path');
      }
    }
    for (const directory of this.#knownLocations) {
      if (!path.isAbsolute(directory)) continue;
      for (const runtime of RUNTIME_COMMANDS) {
        await addCandidate(runtime.kind, path.join(directory, runtime.command), 'known_location');
      }
    }
    for (const file of this.#knownFiles) {
      if (!path.isAbsolute(file.path)) continue;
      await addCandidate(file.kind, file.path, file.source);
    }

    // PATH completeness is about the caller's PATH, not about other bounded
    // sources. On macOS a GUI server may see only /usr/bin:/bin while the
    // user's login shell exposes another install; a known-location or app
    // bundle hit must not suppress that bounded shell lookup. Deduplication
    // still collapses aliases, and a complete PATH starts no extra shell.
    const pathKinds = new Set(
      [...found.values()]
        .filter((candidate) => candidate.source === 'path')
        .map((candidate) => candidate.kind)
    );
    const missingCommands = RUNTIME_COMMANDS.filter(
      (runtime) => !pathKinds.has(runtime.kind)
    ).map((runtime) => runtime.command);
    let shellFailed = false;
    if (missingCommands.length > 0) {
      const shellResult = await this.#resolveLoginShell(missingCommands);
      shellFailed = shellResult.failed === true && shellResult.attempted !== false;
      for (const [command, observedPath] of Object.entries(shellResult.paths)) {
        const runtime = RUNTIME_COMMANDS.find((item) => item.command === command);
        if (runtime === undefined) continue;
        await addCandidate(runtime.kind, observedPath, 'login_shell');
      }
    }

    const registrations = (() => {
      try {
        return this.#registeredInstallations();
      } catch {
        return [];
      }
    })();
    const registrationGroups = new Map<string, RuntimeInstallation[]>();
    for (const installation of registrations) {
      const canonical =
        (await realpathOrUndefined(installation.executablePath)) ??
        path.resolve(installation.executablePath);
      const key = `${installation.kind}\0${canonical}`;
      const group = registrationGroups.get(key);
      if (group === undefined) registrationGroups.set(key, [installation]);
      else group.push(installation);
    }

    const candidates: RuntimeDiscoveryCandidate[] = [...found.values()]
      .sort((left, right) => {
        const leftOrder = KIND_ORDER.get(left.kind) ?? 99;
        const rightOrder = KIND_ORDER.get(right.kind) ?? 99;
        if (leftOrder !== rightOrder) return leftOrder - rightOrder;
        return left.executablePath.localeCompare(right.executablePath);
      })
      .map((candidate) => {
        const key = `${candidate.kind}\0${candidate.executablePath}`;
        const linked = registrationGroups.get(key);
        return {
          kind: candidate.kind,
          executablePath: candidate.executablePath,
          observedPath: candidate.observedPath,
          source: candidate.source,
          version: null,
          adapter: adapterFor(candidate.kind),
          ...(linked?.length === 1 ? { linkedRuntimeId: linked[0]!.runtimeId } : {})
        };
      });

    return {
      observedAt: this.#now(),
      status: shellFailed ? (candidates.length === 0 ? 'error' : 'partial') : 'complete',
      ...(shellFailed ? { reasonCode: 'login_shell_unavailable' } : {}),
      candidates
    };
  }

  async #looksLikeProject(directory: string): Promise<boolean> {
    for (const marker of ['.git', 'package.json']) {
      try {
        await fs.stat(path.join(directory, marker));
        return true;
      } catch {
        // Continue with the next bounded marker.
      }
    }
    return false;
  }

  async #resolveLoginShell(names: readonly string[]): Promise<RuntimeLoginShellResult> {
    const key = [...names].sort().join('\0');
    const cached = this.#loginShellCache;
    if (
      cached !== undefined &&
      cached.key === key &&
      Date.now() - cached.at < this.#loginShellCacheTtlMs
    ) {
      return cached.value;
    }
    let value: RuntimeLoginShellResult;
    try {
      value = await this.#loginShellResolver(names);
    } catch {
      value = { paths: {}, failed: true, attempted: true };
    }
    this.#loginShellCache = { key, at: Date.now(), value };
    return value;
  }
}

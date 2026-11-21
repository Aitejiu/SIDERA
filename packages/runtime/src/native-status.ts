import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type {
  RuntimeAuthorizer,
  RuntimeNativeAuthState,
  RuntimeNativeModel,
  RuntimeNativeStatus,
  RuntimeNativeStatusService,
  RuntimeNativeLoginPlan,
  RuntimeLoginGuidance
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { openCodeAdapterVersionSupported } from './installations.js';
import { authorizeNativeLogin } from './login-authorization.js';
import type { RuntimeStore } from './store.js';

const execFileAsync = promisify(execFile);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_TIMEOUT_MS = 10_000;
const STATUS_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: Parameters<typeof execFileAsync>[2]
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface RuntimeNativeStatusOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly authorizer: RuntimeAuthorizer;
  readonly nativeDataDirectory?: string;
  /** Test/synthetic only; production uses the OpenCode built-in catalog. */
  readonly providerDefinitions?: Readonly<Record<string, unknown>>;
  readonly now?: () => string;
  readonly execFileImpl?: ExecFileLike;
}

/**
 * The XDG_DATA_HOME root OpenCode consumes, not its `opencode` child.
 *
 * OpenCode 2.3.2 resolves `$XDG_DATA_HOME/opencode/opencode.db`; with HOME
 * only it uses `$HOME/.local/share/opencode/opencode.db` on macOS as well.
 * Passing the child as XDG_DATA_HOME would silently move the account to a
 * different database.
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

export function nativeDatabasePath(
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const override = env.OPENCODE_DB?.trim();
  if (override !== undefined && override !== '') {
    // OPENCODE_DB changes OpenCode's database location, not a documented
    // account-only store. Refuse it rather than falling back to the default
    // ledger or executing without the selected account.
    return undefined;
  }
  return path.join(dataRoot, 'opencode', 'opencode.db');
}

function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function loginGuidance(executablePath: string, dataDir?: string): RuntimeLoginGuidance {
  return {
    executablePath,
    argv: ['auth', 'login'],
    display: `${dataDir === undefined ? '' : `XDG_DATA_HOME=${quoteShellArg(dataDir)} `}${quoteShellArg(executablePath)} auth login`
  };
}

function parseModels(stdout: string): RuntimeNativeModel[] {
  const unique = new Map<string, RuntimeNativeModel>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const slash = line.indexOf('/');
    if (slash <= 0 || slash === line.length - 1) continue;
    const providerId = line.slice(0, slash);
    const modelId = line.slice(slash + 1);
    unique.set(`${providerId}\0${modelId}`, { providerId, modelId });
    if (unique.size >= 200) break;
  }
  return [...unique.values()];
}

function parseAuth(
  stdout: string,
  providerId: string,
  providerVerified: boolean
): RuntimeNativeAuthState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { providerId, status: 'unknown', reasonCode: 'auth_query_invalid' };
  }
  if (!Array.isArray(parsed)) {
    return { providerId, status: 'unknown', reasonCode: 'auth_query_invalid' };
  }
  const integration = parsed.find(
    (item) => typeof item === 'object' && item !== null && (item as { id?: unknown }).id === providerId
  ) as { connections?: unknown } | undefined;
  if (integration === undefined) {
    return providerVerified
      ? { providerId, status: 'absent', reasonCode: 'no_native_connection', connectionCount: 0 }
      : { providerId, status: 'unknown', reasonCode: 'native_provider_unconfirmed' };
  }
  if (!Array.isArray(integration.connections)) {
    return { providerId, status: 'unknown', reasonCode: 'native_connections_invalid' };
  }
  const connections = integration.connections.filter(
    (item): item is Record<string, unknown> =>
      typeof item === 'object' && item !== null && item.type === 'credential'
  );
  const count = connections.length;
  if (count === 0) {
    return providerVerified
      ? { providerId, status: 'absent', reasonCode: 'no_native_connection', connectionCount: 0 }
      : { providerId, status: 'unknown', reasonCode: 'native_provider_unconfirmed' };
  }
  // Multiple records mean credentials exist. Native selects its current
  // account; Workbench must not guess, label this as no-login, or ask for a Key.
  if (count > 1) {
    return { providerId, status: 'present', reasonCode: 'multiple_native_connections', connectionCount: count };
  }
  const connection = connections[0]!;
  const status = connection.status;
  if (
    typeof status === 'object' &&
    status !== null &&
    (status as { status?: unknown }).status === 'needs_auth'
  ) {
    return { providerId, status: 'invalid', reasonCode: 'native_connection_needs_auth', connectionCount: 1 };
  }
  return { providerId, status: 'present', reasonCode: 'native_connection_present', connectionCount: 1 };
}

/**
 * Bounded, selected-install metadata for native OpenCode accounts.
 *
 * It runs only `models --standalone` and `auth list --standalone` against the
 * registered executable. It never starts a login, runs a prompt, reads a
 * credential value, or accepts a caller-provided command/URL.
 */
export class OpenCodeNativeStatusService implements RuntimeNativeStatusService {
  readonly #store: RuntimeStore;
  readonly #dataRoot: string;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #nativeDataDirectory: string;
  readonly #providerDefinitions: Readonly<Record<string, unknown>> | undefined;
  readonly #now: () => string;
  readonly #execFile: ExecFileLike;

  constructor(options: RuntimeNativeStatusOptions) {
    this.#store = options.store;
    this.#dataRoot = options.dataRoot;
    this.#authorizer = options.authorizer;
    this.#nativeDataDirectory = options.nativeDataDirectory ?? defaultNativeDataDirectory();
    this.#providerDefinitions = options.providerDefinitions;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#execFile = options.execFileImpl ?? execFileAsync;
  }

  async planLogin(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeLoginPlan> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError('runtime_unavailable', "'runtimeId' must be a UUID.", 'invalid_runtime_id');
    }
    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation || installation.kind !== 'opencode') {
      throw new RuntimeModuleError('runtime_not_found', 'The selected OpenCode installation is not registered.', 'runtime_not_registered');
    }
    if (!openCodeAdapterVersionSupported(installation.version)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'This OpenCode version does not declare the adapter protocol.',
        'opencode_version_unsupported'
      );
    }
    authorizeNativeLogin(this.#authorizer, {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    if (nativeDatabasePath(this.#nativeDataDirectory) === undefined) {
      throw new RuntimeModuleError('runtime_unavailable', 'OPENCODE_DB overrides cannot be used for login.', 'native_db_override_unsupported');
    }
    const guidance = loginGuidance(installation.executablePath, this.#nativeDataDirectory);
    return {
      runtimeId: installation.runtimeId,
      ...(request.providerId?.trim() ? { providerId: request.providerId.trim() } : {}),
      executablePath: guidance.executablePath,
      argv: guidance.argv,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
        XDG_DATA_HOME: this.#nativeDataDirectory,
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
        LANG: 'C',
        LC_ALL: 'C'
      },
      cwd: path.dirname(this.#nativeDataDirectory),
      display: guidance.display
    };
  }

  async inspect(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeStatus> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_runtime_id'
      );
    }
    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The selected runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (installation.kind !== 'opencode') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' does not expose native account metadata in this build.`,
        'unsupported_runtime_kind'
      );
    }
    this.#authorizer.authorize('native.status', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });

    const majorVersion = Number.parseInt(
      /^v?(\d+)/.exec(installation.version)?.[1] ?? '',
      10
    );
    if (!Number.isInteger(majorVersion) || majorVersion < 2) {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        nativeStore: { status: 'unknown', reasonCode: 'opencode_version_unsupported' },
        models: [],
        auth: {
          providerId: request.providerId?.trim() || 'opencode',
          status: 'unsupported',
          reasonCode: 'opencode_version_unsupported'
        }
      };
    }
    await fs.mkdir(this.#dataRoot, { recursive: true, mode: 0o700 });
    const root = await fs.mkdtemp(path.join(this.#dataRoot, 'native-status-'));
    const configDir = path.join(root, 'config');
    const dataDir = this.#nativeDataDirectory;
    const stateDir = path.join(root, 'state');
    const cacheDir = path.join(root, 'cache');
    const tmpDir = path.join(root, 'tmp');
    for (const directory of [configDir, stateDir, cacheDir, tmpDir]) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    }
    await fs.mkdir(path.join(configDir, 'opencode'), { recursive: true, mode: 0o700 });
    const config = {
      $schema: 'https://opencode.ai/config.json',
      ...(this.#providerDefinitions === undefined
        ? {}
        : { provider: this.#providerDefinitions })
    };
    await fs.writeFile(
      path.join(configDir, 'opencode', 'opencode.json'),
      `${JSON.stringify(config, null, 2)}\n`,
      { mode: 0o600 }
    );
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      XDG_CONFIG_HOME: configDir,
      XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir,
      XDG_CACHE_HOME: cacheDir,
      TMPDIR: tmpDir,
      LANG: 'C',
      LC_ALL: 'C'
    };

    try {
      const database = nativeDatabasePath(this.#nativeDataDirectory);
      if (database === undefined) {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: {
            status: 'unknown',
            reasonCode: 'native_db_override_unsupported'
          },
          models: [],
          ...(request.providerId?.trim() === undefined || request.providerId.trim() === ''
            ? {}
            : {
                auth: {
                  providerId: request.providerId.trim(),
                  status: 'unknown' as const,
                  reasonCode: 'native_db_override_unsupported'
                }
              })
        };
      }
      const databaseInfo = await fs.stat(database).catch((error: NodeJS.ErrnoException) => error);
      if (databaseInfo instanceof Error || !databaseInfo.isFile()) {
        const storeStatus =
          databaseInfo instanceof Error && databaseInfo.code === 'ENOENT'
            ? 'missing'
            : databaseInfo instanceof Error && databaseInfo.code === 'EACCES'
              ? 'unreadable'
              : 'unknown';
        const providerId = request.providerId?.trim();
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: {
            status: storeStatus,
            reasonCode:
              storeStatus === 'missing'
                ? 'native_store_missing'
                : storeStatus === 'unreadable'
                  ? 'native_store_unreadable'
                  : 'native_store_unknown'
          },
          models: [],
          ...(providerId === undefined || providerId === ''
            ? {}
            : {
                auth: {
                  providerId,
                  status: 'unknown' as const,
                  reasonCode: 'native_store_unavailable'
                }
              }),
          ...(storeStatus === 'missing'
            ? { login: loginGuidance(installation.executablePath, this.#nativeDataDirectory) }
            : {})
        };
      }
      let modelsOutput: string;
      try {
        const models = await this.#execFile(
          installation.executablePath,
          ['models', '--standalone'],
          { timeout: STATUS_TIMEOUT_MS, maxBuffer: STATUS_MAX_OUTPUT_BYTES, env, cwd: root, windowsHide: true }
        );
        modelsOutput = models.stdout;
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected installation could not report its model catalog.',
          'native_status_models_failed'
        );
      }
      const models = parseModels(modelsOutput);
      const providerVerified =
        request.providerId !== undefined &&
        models.some((model) => model.providerId === request.providerId!.trim());
      let auth: RuntimeNativeAuthState | undefined;
      let login: RuntimeLoginGuidance | undefined;
      if (request.providerId !== undefined && request.providerId.trim() !== '') {
        const providerId = request.providerId.trim();
        try {
          const listed = await this.#execFile(
            installation.executablePath,
            ['auth', 'list', '--format', 'json', '--standalone'],
            { timeout: STATUS_TIMEOUT_MS, maxBuffer: STATUS_MAX_OUTPUT_BYTES, env, cwd: root, windowsHide: true }
          );
          auth = parseAuth(listed.stdout, providerId, providerVerified);
        } catch {
          auth = { providerId, status: 'unknown', reasonCode: 'auth_query_failed' };
        }
        if (auth.status === 'absent' || auth.status === 'invalid') {
          login = loginGuidance(installation.executablePath, this.#nativeDataDirectory);
        }
      }
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        nativeStore: { status: 'ready' },
        models,
        ...(auth === undefined ? {} : { auth }),
        ...(login === undefined ? {} : { login })
      };
    } finally {
      await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

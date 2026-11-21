import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  RuntimeAuthorizer,
  RuntimeNativeModel,
  RuntimeNativeStatus,
  RuntimeNativeStatusService,
  RuntimeNativeLoginPlan
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { authorizeNativeLogin } from './login-authorization.js';
import type { RuntimeStore } from './store.js';
import {
  defaultCodexHome,
  codexEnvironment,
  defaultLoginGuidance,
  inspectCodexNative,
  type CodexEnvironmentOptions
} from './adapters/codex/client.js';
import type { RuntimeProcessSpawner } from './process.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CodexNativeStatusOptions {
  readonly store: RuntimeStore;
  readonly authorizer: RuntimeAuthorizer;
  readonly dataRoot: string;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly homeDirectory?: string;
  readonly pathEnvironment?: string;
  readonly tmpDirectory?: string;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly now?: () => string;
}

function envOptions(options: CodexNativeStatusOptions, codexHome: string): CodexEnvironmentOptions {
  return {
    codexHome,
    ...(options.homeDirectory === undefined ? {} : { home: options.homeDirectory }),
    ...(options.tmpDirectory === undefined ? {} : { tmpDir: options.tmpDirectory }),
    ...(options.pathEnvironment === undefined ? {} : { pathEnv: options.pathEnvironment }),
    ...(options.codexEnvironment === undefined ? {} : { extra: options.codexEnvironment })
  };
}

/**
 * Bounded selected-install metadata for Codex. It reads only the owned
 * app-server account view with token refresh disabled and the installation's
 * own model catalog; it never reads auth.json, prompts for a key, starts a
 * thread or sends a turn.
 */
export class CodexNativeStatusService implements RuntimeNativeStatusService {
  readonly #options: CodexNativeStatusOptions;
  readonly #now: () => string;

  constructor(options: CodexNativeStatusOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async planLogin(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeLoginPlan> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError('runtime_unavailable', "'runtimeId' must be a UUID.", 'invalid_runtime_id');
    }
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation || installation.kind !== 'codex') {
      throw new RuntimeModuleError('runtime_not_found', 'The selected Codex installation is not registered.', 'runtime_not_registered');
    }
    authorizeNativeLogin(this.#options.authorizer, {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const codexHome = this.#options.codexHomeDirectory ?? defaultCodexHome();
    const guidance = defaultLoginGuidance(installation.executablePath, codexHome);
    return {
      runtimeId: installation.runtimeId,
      ...(request.providerId?.trim() ? { providerId: request.providerId.trim() } : {}),
      executablePath: guidance.executablePath,
      argv: guidance.argv,
      env: codexEnvironment(envOptions(this.#options, codexHome)),
      cwd: path.dirname(codexHome),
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
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The selected runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    if (installation.kind !== 'codex') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not a Codex installation.`,
        'unsupported_runtime_kind'
      );
    }
    this.#options.authorizer.authorize('native.status', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });

    const codexHome =
      this.#options.codexHomeDirectory ?? defaultCodexHome();
    if (!path.isAbsolute(codexHome)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'CODEX_HOME must be an absolute path for native status.',
        'codex_home_invalid'
      );
    }
    const login = defaultLoginGuidance(installation.executablePath, codexHome);
    let storeState: RuntimeNativeStatus['nativeStore'] = { status: 'ready' };
    try {
      const info = await fs.stat(codexHome);
      if (!info.isDirectory()) {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unknown', reasonCode: 'codex_store_not_directory' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'openai',
            status: 'unknown' as const,
            reasonCode: 'codex_store_not_directory'
          }
        };
      }
      await fs.access(codexHome, fsConstants.R_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'missing', reasonCode: 'codex_store_missing' },
          models: [],
          ...(request.providerId?.trim() === undefined || request.providerId.trim() === ''
            ? {
                auth: {
                  providerId: 'openai',
                  status: 'unknown' as const,
                  reasonCode: 'codex_store_missing'
                }
              }
            : {
                auth: {
                  providerId: request.providerId.trim(),
                  status: 'unknown' as const,
                  reasonCode: 'codex_store_missing'
                }
              }),
          login
        };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unreadable', reasonCode: 'codex_store_unreadable' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'openai',
            status: 'unknown' as const,
            reasonCode: 'codex_store_unreadable'
          }
        };
      }
      storeState = { status: 'unknown', reasonCode: 'codex_store_unknown' };
    }

    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const statusRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'codex-status-'));
    let observation: Awaited<ReturnType<typeof inspectCodexNative>>;
    try {
      observation = await inspectCodexNative({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env: codexEnvironment(envOptions(this.#options, codexHome)),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(statusRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    const providerId = observation.catalog.providerId;
    const models: RuntimeNativeModel[] = observation.catalog.models.map((model) => ({
      providerId,
      modelId: model.modelId,
      ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
      ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
      ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
      catalogSource: observation.catalog.source,
      ...(model.isDefault === true ? { isDefault: true } : {})
    }));
    const requestedProvider = request.providerId?.trim();
    const authProvider = requestedProvider || providerId;
    const providerMatches =
      requestedProvider === undefined ||
      requestedProvider === providerId ||
      models.some((model) => model.providerId === requestedProvider);
    let auth;
    if (!observation.catalog.providerListAvailable) {
      auth = {
        providerId: authProvider,
        status: 'unknown' as const,
        reasonCode: 'native_provider_list_unavailable'
      };
    } else if (!providerMatches) {
      auth = {
        providerId: authProvider,
        status: 'unknown' as const,
        reasonCode: 'native_provider_unconfirmed'
      };
    } else if (observation.catalog.authMode === 'environment_variable') {
      auth =
        observation.catalog.envKey !== undefined && observation.catalog.envKeyPresent === true
          ? {
              providerId: authProvider,
              status: 'present' as const,
              reasonCode: 'native_provider_env_present',
              requiredEnvKey: observation.catalog.envKey
            }
          : {
              providerId: authProvider,
              status: 'absent' as const,
              reasonCode: 'native_provider_env_missing',
              ...(observation.catalog.envKey === undefined
                ? {}
                : { requiredEnvKey: observation.catalog.envKey })
            };
    } else if (observation.catalog.authMode === 'none') {
      auth = {
        providerId: authProvider,
        status: 'present' as const,
        reasonCode: 'native_provider_no_auth'
      };
    } else if (observation.catalog.authMode === 'openai') {
      auth = {
        providerId: authProvider,
        status: observation.account.status,
        reasonCode: observation.account.reasonCode
      };
    } else {
      auth = {
        providerId: authProvider,
        status: 'unknown' as const,
        reasonCode: 'native_provider_auth_unconfirmed'
      };
    }
    return {
      runtimeId: installation.runtimeId,
      executablePath: installation.executablePath,
      executableVersion: installation.version,
      checkedAt: this.#now(),
      nativeStore: storeState,
      models,
      auth,
      ...(observation.catalog.providerListAvailable &&
      observation.catalog.authMode === 'openai' &&
      observation.account.status === 'absent'
        ? { login }
        : {})
    };
  }
}

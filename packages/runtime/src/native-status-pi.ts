import { promises as fs } from 'node:fs';
import os from 'node:os';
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
import type { RuntimeProcessSpawner } from './process.js';
import {
  listPiCatalog,
  piEnvironment,
  piLoginGuidance,
  readPiAccount,
  resolvePiAgentDirectory,
  type PiCatalogObservation
} from './adapters/pi/client.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface PiNativeStatusOptions {
  readonly store: RuntimeStore;
  readonly authorizer: RuntimeAuthorizer;
  readonly dataRoot: string;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly homeDirectory?: string;
  readonly pathEnvironment?: string;
  readonly tmpDirectory?: string;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly now?: () => string;
}

function environment(
  options: PiNativeStatusOptions,
  agentDir: string,
  providerId?: string
): Record<string, string> {
  return piEnvironment({
    agentDir,
    ...(providerId === undefined ? {} : { providerId }),
    ...(options.homeDirectory === undefined ? {} : { home: options.homeDirectory }),
    ...(options.tmpDirectory === undefined ? {} : { tmpDir: options.tmpDirectory }),
    ...(options.pathEnvironment === undefined ? {} : { pathEnv: options.pathEnvironment }),
    ...(options.piEnvironment === undefined ? {} : { extra: options.piEnvironment })
  });
}

export class PiNativeStatusService implements RuntimeNativeStatusService {
  readonly #options: PiNativeStatusOptions;
  readonly #now: () => string;

  constructor(options: PiNativeStatusOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async planLogin(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeLoginPlan> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError('runtime_unavailable', "'runtimeId' must be a UUID.", 'invalid_runtime_id');
    }
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation || installation.kind !== 'pi') {
      throw new RuntimeModuleError('runtime_not_found', 'The selected Pi installation is not registered.', 'runtime_not_registered');
    }
    authorizeNativeLogin(this.#options.authorizer, {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const home = this.#options.homeDirectory ?? this.#options.piEnvironment?.HOME ?? process.env.HOME ?? os.homedir();
    const configured = this.#options.piAgentDirectory ?? process.env.PI_CODING_AGENT_DIR;
    const agentDir = configured === undefined || configured.trim() === ''
      ? path.join(home, '.pi', 'agent')
      : resolvePiAgentDirectory(configured, home);
    const providerId = request.providerId?.trim() || undefined;
    const guidance = piLoginGuidance(installation.executablePath, providerId, agentDir);
    return {
      runtimeId: installation.runtimeId,
      ...(providerId === undefined ? {} : { providerId }),
      executablePath: guidance.executablePath,
      argv: guidance.argv,
      env: piEnvironment({
        agentDir,
        ...(providerId === undefined ? {} : { providerId }),
        home,
        ...(this.#options.pathEnvironment === undefined ? {} : { pathEnv: this.#options.pathEnvironment }),
        ...(this.#options.tmpDirectory === undefined ? {} : { tmpDir: this.#options.tmpDirectory }),
        ...(this.#options.piEnvironment === undefined ? {} : { extra: this.#options.piEnvironment })
      }),
      cwd: home,
      display: guidance.display,
      ...(guidance.hint === undefined ? {} : { hint: guidance.hint })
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
    if (installation.kind !== 'pi') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not a Pi installation.`,
        'unsupported_runtime_kind'
      );
    }
    this.#options.authorizer.authorize('native.status', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });

    const home = this.#options.homeDirectory ?? this.#options.piEnvironment?.HOME ?? process.env.HOME ?? os.homedir();
    const configuredAgentDir = this.#options.piAgentDirectory ?? process.env.PI_CODING_AGENT_DIR;
    const agentDir = configuredAgentDir === undefined || configuredAgentDir.trim() === ''
      ? path.join(home, '.pi', 'agent')
      : resolvePiAgentDirectory(configuredAgentDir, home);
    const genericLogin = piLoginGuidance(installation.executablePath, undefined, agentDir);
    let storeState: RuntimeNativeStatus['nativeStore'] = { status: 'ready' };
    try {
      const info = await fs.stat(agentDir);
      if (!info.isDirectory()) {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unknown', reasonCode: 'pi_agent_dir_not_directory' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'pi',
            status: 'unknown',
            reasonCode: 'pi_agent_dir_not_directory'
          }
        };
      }
      await fs.access(agentDir, fs.constants.R_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'missing', reasonCode: 'pi_agent_dir_missing' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'pi',
            status: 'unknown',
            reasonCode: 'pi_agent_dir_missing'
          },
          login: genericLogin
        };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unreadable', reasonCode: 'pi_agent_dir_unreadable' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'pi',
            status: 'unknown',
            reasonCode: 'pi_agent_dir_unreadable'
          }
        };
      }
      storeState = { status: 'unknown', reasonCode: 'pi_agent_dir_unknown' };
    }

    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const statusRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'pi-status-'));
    let catalog: PiCatalogObservation | undefined;
    try {
      catalog = await listPiCatalog({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env: environment(this.#options, agentDir, request.providerId?.trim() || undefined),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(statusRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    if (catalog === undefined) {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        nativeStore: storeState,
        models: [],
        auth: { providerId: request.providerId?.trim() || 'pi', status: 'unknown', reasonCode: 'native_catalog_unavailable' },
        login: genericLogin
      };
    }
    const requestedProvider = request.providerId?.trim() ?? '';
    const providerIds = new Set(catalog.models.map((model) => model.providerId));
    const models: RuntimeNativeModel[] = catalog.models.map((model) => ({
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
      ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
      ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
      ...(model.input === undefined ? {} : { input: model.input }),
      catalogSource: catalog.source === 'live' ? 'live' : 'unconfirmed'
    }));

    if (requestedProvider === '') {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        nativeStore: storeState,
        models,
        auth: {
          providerId: 'pi',
          status: 'unknown',
          reasonCode: catalog.models.length === 0 ? 'native_catalog_empty' : 'native_provider_unselected'
        },
        ...(catalog.models.length === 0 ? { login: genericLogin } : {})
      };
    }
    if (!providerIds.has(requestedProvider)) {
      return {
        runtimeId: installation.runtimeId,
        executablePath: installation.executablePath,
        executableVersion: installation.version,
        checkedAt: this.#now(),
        nativeStore: storeState,
        models,
        auth: {
          providerId: requestedProvider,
          status: 'unknown',
          reasonCode: 'native_provider_unrecognized'
        }
      };
    }

    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const authRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'pi-status-auth-'));
    let account;
    try {
      account = await readPiAccount({
        executablePath: installation.executablePath,
        providerId: requestedProvider,
        cwd: authRoot,
        env: environment(this.#options, agentDir, requestedProvider),
        ...(this.#options.processSpawner === undefined
          ? {}
          : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(authRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    const auth = {
      providerId: requestedProvider,
      status: account.status,
      reasonCode: account.reasonCode
    } as const;
    return {
      runtimeId: installation.runtimeId,
      executablePath: installation.executablePath,
      executableVersion: installation.version,
      checkedAt: this.#now(),
      nativeStore: storeState,
      models,
      auth,
      ...(account.status === 'absent' || account.status === 'invalid'
        ? { login: piLoginGuidance(installation.executablePath, requestedProvider, agentDir) }
        : {})
    };
  }
}

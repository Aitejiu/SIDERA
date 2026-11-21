import { promises as fs } from 'node:fs';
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
  claudeAuthEnvironmentPresent,
  claudeEnvironment,
  claudeLoginGuidance,
  defaultClaudeConfigDir,
  listClaudeModels,
  readClaudeAccount,
  type ClaudeEnvironmentOptions
} from './adapters/claude/client.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ClaudeNativeStatusOptions {
  readonly store: RuntimeStore;
  readonly authorizer: RuntimeAuthorizer;
  readonly dataRoot: string;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly homeDirectory?: string;
  readonly pathEnvironment?: string;
  readonly tmpDirectory?: string;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly now?: () => string;
}

function environment(options: ClaudeNativeStatusOptions, configDir: string): Record<string, string> {
  return claudeEnvironment({
    configDir,
    ...(options.homeDirectory === undefined ? {} : { home: options.homeDirectory }),
    ...(options.tmpDirectory === undefined ? {} : { tmpDir: options.tmpDirectory }),
    ...(options.pathEnvironment === undefined ? {} : { pathEnv: options.pathEnvironment }),
    ...(options.claudeEnvironment === undefined ? {} : { extra: options.claudeEnvironment })
  });
}

export class ClaudeNativeStatusService implements RuntimeNativeStatusService {
  readonly #options: ClaudeNativeStatusOptions;
  readonly #now: () => string;

  constructor(options: ClaudeNativeStatusOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async planLogin(request: { readonly runtimeId: string; readonly providerId?: string }): Promise<RuntimeNativeLoginPlan> {
    if (!UUID_PATTERN.test(request.runtimeId)) {
      throw new RuntimeModuleError('runtime_unavailable', "'runtimeId' must be a UUID.", 'invalid_runtime_id');
    }
    const installation = this.#options.store.getInstallation(request.runtimeId);
    if (!installation || installation.kind !== 'claude') {
      throw new RuntimeModuleError('runtime_not_found', 'The selected Claude installation is not registered.', 'runtime_not_registered');
    }
    authorizeNativeLogin(this.#options.authorizer, {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const configDir = this.#options.claudeConfigDirectory ?? defaultClaudeConfigDir();
    const guidance = claudeLoginGuidance(installation.executablePath, configDir);
    return {
      runtimeId: installation.runtimeId,
      ...(request.providerId?.trim() ? { providerId: request.providerId.trim() } : {}),
      executablePath: guidance.executablePath,
      argv: guidance.argv,
      env: claudeEnvironment({
        configDir,
        ...(this.#options.homeDirectory === undefined ? {} : { home: this.#options.homeDirectory }),
        ...(this.#options.tmpDirectory === undefined ? {} : { tmpDir: this.#options.tmpDirectory }),
        ...(this.#options.pathEnvironment === undefined ? {} : { pathEnv: this.#options.pathEnvironment }),
        ...(this.#options.claudeEnvironment === undefined ? {} : { extra: this.#options.claudeEnvironment })
      }),
      cwd: path.dirname(configDir),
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
    if (installation.kind !== 'claude') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not a Claude installation.`,
        'unsupported_runtime_kind'
      );
    }
    this.#options.authorizer.authorize('native.status', {
      actor: 'local-owner',
      scopeId: request.runtimeId,
      runtimeId: request.runtimeId,
      ...(request.providerId === undefined ? {} : { providerId: request.providerId })
    });
    const configDir = this.#options.claudeConfigDirectory ?? defaultClaudeConfigDir();
    if (!path.isAbsolute(configDir)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'CLAUDE_CONFIG_DIR must be an absolute path for native status.',
        'claude_config_dir_invalid'
      );
    }
    const login = claudeLoginGuidance(installation.executablePath, configDir);
    const authEnvPresent = claudeAuthEnvironmentPresent(this.#options.claudeEnvironment);
    let detectionDir = configDir;
    let scratchDir: string | undefined;
    let storeState: RuntimeNativeStatus['nativeStore'] = { status: 'ready' };
    try {
      const info = await fs.stat(configDir);
      if (!info.isDirectory()) {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unknown', reasonCode: 'claude_config_not_directory' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'anthropic',
            status: 'unknown' as const,
            reasonCode: 'claude_config_not_directory'
          }
        };
      }
      await fs.access(configDir, fs.constants.R_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (!authEnvPresent) {
          return {
            runtimeId: installation.runtimeId,
            executablePath: installation.executablePath,
            executableVersion: installation.version,
            checkedAt: this.#now(),
            nativeStore: { status: 'missing', reasonCode: 'claude_config_missing' },
            models: [],
            auth: {
              providerId: request.providerId?.trim() || 'anthropic',
              status: 'unknown' as const,
              reasonCode: 'claude_config_missing'
            },
            login
          };
        }
        storeState = { status: 'missing', reasonCode: 'claude_config_missing' };
        await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
        scratchDir = await fs.mkdtemp(path.join(this.#options.dataRoot, 'claude-status-profile-'));
        detectionDir = scratchDir;
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return {
          runtimeId: installation.runtimeId,
          executablePath: installation.executablePath,
          executableVersion: installation.version,
          checkedAt: this.#now(),
          nativeStore: { status: 'unreadable', reasonCode: 'claude_config_unreadable' },
          models: [],
          auth: {
            providerId: request.providerId?.trim() || 'anthropic',
            status: 'unknown' as const,
            reasonCode: 'claude_config_unreadable'
          }
        };
      }
      if (code !== 'ENOENT') {
        storeState = { status: 'unknown', reasonCode: 'claude_config_unknown' };
      }
    }
    await fs.mkdir(this.#options.dataRoot, { recursive: true, mode: 0o700 });
    const statusRoot = await fs.mkdtemp(path.join(this.#options.dataRoot, 'claude-status-'));
    let account;
    let catalog;
    try {
      const env = environment(this.#options, detectionDir);
      account = await readClaudeAccount({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined
          ? {}
          : { spawner: this.#options.processSpawner })
      });
      catalog = await listClaudeModels({
        executablePath: installation.executablePath,
        cwd: statusRoot,
        env,
        ...(this.#options.processSpawner === undefined
          ? {}
          : { spawner: this.#options.processSpawner })
      });
    } finally {
      await fs.rm(statusRoot, { recursive: true, force: true }).catch(() => undefined);
      if (scratchDir !== undefined) {
        await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const providerId = 'anthropic';
    const authProvider = request.providerId?.trim() || providerId;
    const providerMatches =
      request.providerId === undefined ||
      request.providerId.trim() === '' ||
      request.providerId.trim() === providerId;
    const auth = !providerMatches
      ? {
          providerId: authProvider,
          status: 'unknown' as const,
          reasonCode: 'native_provider_unconfirmed'
        }
      : {
          providerId: authProvider,
          status: account.status,
          reasonCode: account.reasonCode
        };
    const models: RuntimeNativeModel[] = catalog.models.map((model) => ({
      providerId,
      modelId: model.modelId,
      ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
      ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
      catalogSource: catalog.source,
      ...(model.isDefault === true ? { isDefault: true } : {})
    }));
    return {
      runtimeId: installation.runtimeId,
      executablePath: installation.executablePath,
      executableVersion: installation.version,
      checkedAt: this.#now(),
      nativeStore: storeState,
      models,
      auth,
      ...((account.status === 'absent' || account.status === 'invalid') && providerMatches
        ? { login }
        : {})
    };
  }
}

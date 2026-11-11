import { mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import type {
  RuntimeAuthorizer,
  RuntimeNativeSession,
  RuntimeNativeSessionService,
  RuntimePreparation,
  RuntimePreparationRequest,
  RuntimeSecretReader
} from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import { OpenCodeHttpClient, type FetchLike } from './adapters/opencode/client.js';
import type { NativeModelInfo, NativeSessionInfo } from './adapters/opencode/protocol.js';
import type { ManagedProcess } from './process.js';
import { OpenCodeProcessManager, type RuntimeProcessSpawner } from './process.js';
import { RuntimeStore } from './store.js';

const SECRET_ENV_NAME = 'WORKBENCH_OPENCODE_MODEL_KEY';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value: string, field: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

function accessibleWorkspace(value: string): string {
  if (!path.isAbsolute(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must be absolute.',
      'workspace_not_absolute'
    );
  }
  try {
    if (!statSync(value).isDirectory()) throw new Error('not a directory');
    return realpathSync(value);
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must exist and be accessible.',
      'workspace_unavailable'
    );
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function providerAliasFor(snapshotHash: string): string {
  return `owned-${snapshotHash.slice(0, 12)}`;
}

export function agentIdFor(scopeId: string): string {
  return `owned-${scopeId.slice(0, 8)}`;
}

export interface NativeServiceOptions {
  readonly store: RuntimeStore;
  readonly processManager: OpenCodeProcessManager;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly secretReader: RuntimeSecretReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly fetchImpl?: FetchLike;
}

export class RuntimeNativeService implements RuntimeNativeSessionService {
  readonly #store: RuntimeStore;
  readonly #processManager: OpenCodeProcessManager;
  readonly #runtimeId: string;
  readonly #dataRoot: string;
  readonly #secretReader: RuntimeSecretReader;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #fetchImpl: FetchLike | undefined;

  constructor(options: NativeServiceOptions) {
    this.#store = options.store;
    this.#processManager = options.processManager;
    this.#runtimeId = options.runtimeId;
    this.#dataRoot = options.dataRoot;
    this.#secretReader = options.secretReader;
    this.#authorizer = options.authorizer;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#fetchImpl = options.fetchImpl;
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation request selected a different runtime installation.',
        'runtime_id_mismatch'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    this.#authorizer.authorize('prepare', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory
    });
    const model = request.settings.model;
    if (!model) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before native preparation.',
        'missing_model'
      );
    }
    if (request.settings.skills.length > 0 || request.settings.mcp.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Native Skill/MCP delivery is not available in W04A.',
        'resources_unsupported'
      );
    }
    const credentialIds = request.settings.credentialIds ?? [];
    if (credentialIds.length === 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A model credential binding is required for this provider.',
        'credential_required'
      );
    }
    if (credentialIds.length > 1) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A W04A provider accepts exactly one credential binding.',
        'credential_ambiguous'
      );
    }
    assertUuid(credentialIds[0]!, 'credentialId');
    const secret = await this.#secretReader.read(
      { actor: 'local-owner', purpose: 'model-provider', scopeId: request.scopeId },
      credentialIds[0]!
    );
    const finalVariant = request.settings.thinking?.variant ?? model.variant;
    const runtime = this.#store.getInstallation(this.#runtimeId);
    if (!runtime) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    const snapshotHash = hash({
      runtimeId: this.#runtimeId,
      runtimeVersion: runtime.version,
      scopeId: request.scopeId,
      settings: request.settings,
      credential: { credentialId: secret.credentialId, version: secret.version },
      variant: finalVariant ?? null,
      agentId: agentIdFor(request.scopeId)
    });
    const alias = providerAliasFor(snapshotHash);
    const agentId = agentIdFor(request.scopeId);
    const root = path.join(this.#dataRoot, 'runtime', this.#runtimeId);
    const configDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'config');
    const stateDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'state');
    const cacheDir = path.join(root, 'scopes', request.scopeId, snapshotHash, 'cache');
    const dataDir = path.join(root, 'native-data');
    for (const dir of [configDir, stateDir, cacheDir, dataDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const configPath = path.join(configDir, 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const config = {
      $schema: 'https://opencode.ai/config.json',
      providers: {
        [alias]: {
          canonical: model.providerId,
          env: [SECRET_ENV_NAME],
          models: { [model.modelId]: {} }
        }
      },
      model: {
        providerID: alias,
        model: model.modelId,
        ...(finalVariant === undefined ? {} : { variant: finalVariant })
      },
      default_agent: agentId,
      agents: {
        [agentId]: {
          mode: 'primary',
          system: request.settings.instructions.join('\n'),
          model: {
            providerID: alias,
            model: model.modelId,
            ...(finalVariant === undefined ? {} : { variant: finalVariant })
          }
        }
      },
      policies: [
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: alias, effect: 'allow' },
        { action: 'skill.use', resource: '*', effect: 'deny' },
        { action: 'mcp.use', resource: '*', effect: 'deny' }
      ]
    };
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

    const process = await this.#processManager.prepare({
      scopeId: request.scopeId,
      snapshotHash,
      configDir,
      dataDir,
      stateDir,
      cacheDir,
      secretEnv: { [SECRET_ENV_NAME]: secret.value }
    });
    try {
      await this.#verifyMetadata(
        process,
        alias,
        model.modelId,
        finalVariant,
        agentId,
        workspaceDirectory
      );
    } catch (error) {
      await this.#processManager.closeProcess(process.processId).catch(() => undefined);
      throw error;
    }
    const preparationId = this.#idFactory();
    const createdAt = this.#now();
    const preparation: RuntimePreparation = {
      preparationId,
      runtimeId: this.#runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: { ...model, ...(finalVariant === undefined ? {} : { variant: finalVariant }) },
      agentId,
      workspaceDirectory,
      status: 'ready'
    };
    this.#store.addPreparation({
      preparationId,
      runtimeId: this.#runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      processId: process.processId,
      agentId,
      model: preparation.model,
      workspaceDirectory,
      configPath,
      createdAt
    });
    return preparation;
  }

  async #verifyMetadata(
    process: ManagedProcess,
    alias: string,
    modelId: string,
    variant: string | undefined,
    agentId: string,
    directory: string
  ): Promise<void> {
    const client = new OpenCodeHttpClient({
      baseUrl: `http://127.0.0.1:${process.port}`,
      password: process.password,
      timeoutMs: 5_000,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
    });
    let models: readonly NativeModelInfo[];
    try {
      models = await client.listModels(directory);
    } catch (error) {
      throw this.#metadataError(error);
    }
    const model = models.find((candidate) => candidate.providerID === alias && candidate.id === modelId);
    if (!model || model.status !== 'active' || model.enabled !== true) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned provider/model did not appear active at the target location.',
        'preparation_model_mismatch'
      );
    }
    if (variant !== undefined) {
      const variantInfo = model.variants.find((item) => item.id === variant);
      if (!variantInfo || variantInfo.settings?.reasoningEffort !== variant) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The requested model variant was not present with the expected reasoning setting.',
          'preparation_variant_mismatch'
        );
      }
    }
    const agents = await client.listAgents(directory);
    if (!agents.some((agent) => agent.id === agentId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned agent did not appear in the prepared location.',
        'preparation_agent_mismatch'
      );
    }
  }

  #metadataError(error: unknown): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      `Native metadata verification failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      'preparation_metadata_failed'
    );
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    assertUuid(input.preparationId, 'preparationId');
    const preparation = this.#store.getPreparation(input.preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    this.#authorizer.authorize('session.create', {
      actor: 'local-owner',
      scopeId: preparation.scopeId,
      runtimeId: this.#runtimeId,
      preparationId: preparation.preparationId,
      workspaceDirectory: preparation.workspaceDirectory
    });
    const process = this.#processManager.getManaged(preparation.processId);
    if (!process) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native process is no longer available.',
        'process_not_available'
      );
    }
    const nativeSessionId = `ses_${Date.now().toString(36)}${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const title = input.title ?? `workbench-${preparation.scopeId.slice(0, 8)}`;
    const createdAt = this.#now();
    const model = preparation.model;
    this.#store.addSession({
      nativeSessionId,
      runtimeId: this.#runtimeId,
      scopeId: preparation.scopeId,
      snapshotHash: preparation.snapshotHash,
      preparationId: preparation.preparationId,
      directory: preparation.workspaceDirectory,
      model,
      agentId: preparation.agentId,
      title,
      state: 'provisioning',
      createdAt,
      updatedAt: createdAt
    });

    const client = this.#client(process);
    try {
      await client.createSession({
        id: nativeSessionId,
        title,
        directory: preparation.workspaceDirectory,
        model: {
          providerID: providerAliasFor(preparation.snapshotHash),
          id: model.modelId,
          ...(model.variant === undefined ? {} : { variant: model.variant })
        },
        agent: preparation.agentId,
        metadata: {
          owner: 'workbench',
          scopeId: preparation.scopeId,
          snapshotHash: preparation.snapshotHash,
          preparationId: preparation.preparationId
        }
      });
    } catch (error) {
      this.#store.updateSessionState(nativeSessionId, 'unverified');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Native Session create failed for owned id '${nativeSessionId}': ${
          error instanceof Error ? error.message : String(error)
        }`,
        'session_create_unknown'
      );
    }

    try {
      const readBack = await client.getSession(nativeSessionId);
      this.#assertSession(preparation, readBack, nativeSessionId, title);
      this.#store.updateSessionState(nativeSessionId, 'ready');
    } catch (error) {
      this.#store.updateSessionState(nativeSessionId, 'unverified');
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Native Session '${nativeSessionId}' did not read back the owned identity: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'session_readback_mismatch'
      );
    }
    return this.#publicSession(nativeSessionId)!;
  }

  async getSession(nativeSessionId: string): Promise<RuntimeNativeSession> {
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.state !== 'ready') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is not confirmed ready.',
        'session_not_ready'
      );
    }
    this.#authorizer.authorize('session.get', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: nativeSessionId,
      workspaceDirectory: row.directory
    });
    const preparation = this.#store.getPreparation(row.preparationId);
    const process = preparation && this.#processManager.getManaged(preparation.processId);
    if (!preparation || !process) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native process is no longer available.',
        'process_not_available'
      );
    }
    const client = this.#client(process);
    const native = await client.getSession(nativeSessionId);
    this.#assertSession(preparation, native, nativeSessionId, row.title);
    return this.#publicSession(nativeSessionId)!;
  }

  async moveSession(nativeSessionId: string, directory: string): Promise<RuntimeNativeSession> {
    const target = accessibleWorkspace(directory);
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (row.state !== 'ready') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native Session is not confirmed ready.',
        'session_not_ready'
      );
    }
    this.#authorizer.authorize('session.move', {
      actor: 'local-owner',
      scopeId: row.scopeId,
      runtimeId: row.runtimeId,
      nativeSessionId: nativeSessionId,
      workspaceDirectory: target
    });
    const preparation = this.#store.getPreparation(row.preparationId);
    const process = preparation && this.#processManager.getManaged(preparation.processId);
    if (!preparation || !process) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The owned native process is no longer available.',
        'process_not_available'
      );
    }
    const client = this.#client(process);
    await client.moveSession(nativeSessionId, target);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const native = await client.getSession(nativeSessionId);
      if (native.location.directory === target) {
        this.#store.updateSessionDirectory(nativeSessionId, target);
        return this.#publicSession(nativeSessionId)!;
      }
      if (Date.now() > deadline) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Move for native Session '${nativeSessionId}' was accepted but the target location was not confirmed.`,
          'session_move_unconfirmed'
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  #client(process: ManagedProcess): OpenCodeHttpClient {
    return new OpenCodeHttpClient({
      baseUrl: `http://127.0.0.1:${process.port}`,
      password: process.password,
      timeoutMs: 10_000,
      ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
    });
  }

  #assertSession(
    preparation: { scopeId: string; snapshotHash: string; preparationId: string; workspaceDirectory: string; model: { modelId: string; variant?: string }; agentId: string },
    native: NativeSessionInfo,
    expectedSessionId: string,
    title: string
  ): void {
    const alias = providerAliasFor(preparation.snapshotHash);
    if (
      native.id !== expectedSessionId ||
      native.title !== title ||
      native.agent !== preparation.agentId ||
      native.model?.providerID !== alias ||
      native.model?.id !== preparation.model.modelId ||
      native.model?.variant !== preparation.model.variant ||
      native.metadata?.owner !== 'workbench' ||
      native.metadata?.scopeId !== preparation.scopeId ||
      native.metadata?.preparationId !== preparation.preparationId
    ) {
      throw new Error('native Session identity/configuration mismatch');
    }
  }

  #publicSession(nativeSessionId: string): RuntimeNativeSession | undefined {
    const row = this.#store.getSession(nativeSessionId);
    if (!row) return undefined;
    return {
      nativeSessionId: row.nativeSessionId,
      runtimeId: row.runtimeId,
      scopeId: row.scopeId,
      snapshotHash: row.snapshotHash,
      directory: row.directory,
      model: row.model,
      agentId: row.agentId,
      title: row.title,
      createdAt: row.createdAt
    };
  }

  async dispose(): Promise<void> {
    await this.#processManager.dispose();
  }
}

export interface NativeDispatcherOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly secretReader: RuntimeSecretReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => string;
  readonly idFactory?: () => string;
  readonly findFreePort?: () => Promise<number>;
}

/**
 * Lazily creates one native facade per registered installation. A module is not
 * pinned to a single runtime id; preparation and Session lookup use the owned
 * persisted runtime binding.
 */
export class RuntimeNativeSessionDispatcher implements RuntimeNativeSessionService {
  readonly #options: NativeDispatcherOptions;
  readonly #facades = new Map<string, RuntimeNativeService>();

  constructor(options: NativeDispatcherOptions) {
    this.#options = options;
  }

  #facade(runtimeId: string): RuntimeNativeService {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runtimeId)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'runtimeId' must be a UUID.",
        'invalid_runtime_id'
      );
    }
    const existing = this.#facades.get(runtimeId);
    if (existing) return existing;
    const installation = this.#options.store.getInstallation(runtimeId);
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
        `Runtime kind '${installation.kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }
    const processManager = new OpenCodeProcessManager({
      store: this.#options.store,
      runtimeId,
      dataRoot: this.#options.dataRoot,
      ...(this.#options.processSpawner === undefined
        ? {}
        : { spawner: this.#options.processSpawner }),
      ...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.idFactory === undefined
        ? {}
        : { idFactory: this.#options.idFactory }),
      ...(this.#options.findFreePort === undefined
        ? {}
        : { findFreePort: this.#options.findFreePort })
    });
    const facade = new RuntimeNativeService({
      store: this.#options.store,
      processManager,
      runtimeId,
      dataRoot: this.#options.dataRoot,
      secretReader: this.#options.secretReader,
      authorizer: this.#options.authorizer,
      ...(this.#options.fetchImpl === undefined ? {} : { fetchImpl: this.#options.fetchImpl }),
      ...(this.#options.now === undefined ? {} : { now: this.#options.now }),
      ...(this.#options.idFactory === undefined
        ? {}
        : { idFactory: this.#options.idFactory })
    });
    this.#facades.set(runtimeId, facade);
    return facade;
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    return this.#facade(request.runtimeId).prepare(request);
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    const preparation = this.#options.store.getPreparation(input.preparationId);
    if (!preparation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The preparation was not found.',
        'preparation_not_found'
      );
    }
    return this.#facade(preparation.runtimeId).createSession(input);
  }

  async getSession(nativeSessionId: string): Promise<RuntimeNativeSession> {
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    return this.#facade(row.runtimeId).getSession(nativeSessionId);
  }

  async moveSession(nativeSessionId: string, directory: string): Promise<RuntimeNativeSession> {
    const row = this.#options.store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    return this.#facade(row.runtimeId).moveSession(nativeSessionId, directory);
  }

  async dispose(): Promise<void> {
    for (const facade of this.#facades.values()) {
      await facade.dispose();
    }
    this.#facades.clear();
  }
}

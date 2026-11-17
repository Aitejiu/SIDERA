import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type {
  ModelSelection,
  RuntimeAuthorizer,
  RuntimeModelInspection,
  RuntimeModelInspectionRequest,
  RuntimeModelInspectionService,
  RuntimeModelSelection,
  RuntimeModelSummary,
  RuntimeProviderSummary,
  RuntimeSecretReader
} from './contracts.js';
import { WORKBENCH_CONTRACT_VERSION } from './contracts.js';
import { RuntimeModuleError } from './errors.js';
import {
  OpenCodeHttpClient,
  type FetchLike
} from './adapters/opencode/client.js';
import type { NativeModelInfo, NativeProviderInfo } from './adapters/opencode/protocol.js';
import type { ManagedProcessLease, OpenCodeProcessManager } from './process.js';

const SECRET_ENV_NAME = 'WORKBENCH_OPENCODE_MODEL_KEY';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ModelInspectionOptions {
  readonly processManager: OpenCodeProcessManager;
  readonly runtimeId: string;
  readonly dataRoot: string;
  readonly secretReader: RuntimeSecretReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly now?: () => string;
  readonly fetchImpl?: FetchLike;
  readonly metadataTimeoutMs?: number;
  readonly metadataPollIntervalMs?: number;
  readonly isClosing?: () => boolean;
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function uuid(value: string, field: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_request'
    );
  }
  return value;
}

function identifier(value: string, field: string): string {
  if (typeof value !== 'string') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-empty identifier.`,
      'invalid_request'
    );
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 500 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a non-empty identifier.`,
      'invalid_request'
    );
  }
  return trimmed;
}

function workspace(value: string): string {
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

function providerSummary(
  provider: NativeProviderInfo,
  requestedProviderId: string | undefined,
  alias: string | undefined
): RuntimeProviderSummary | null {
  const isSelectedAlias = alias !== undefined && provider.id === alias;
  if (isSelectedAlias) {
    if (provider.canonical === undefined) return null;
    return {
      providerId: provider.canonical,
      canonicalProviderId: provider.canonical,
      name:
        provider.name === provider.id || provider.name.trim() === ''
          ? requestedProviderId ?? provider.canonical
          : provider.name,
      activation: provider.activation
    };
  }
  return {
    providerId: provider.id,
    ...(provider.canonical === undefined ? {} : { canonicalProviderId: provider.canonical }),
    name: provider.name,
    activation: provider.activation
  };
}

function modelSummary(
  model: NativeModelInfo,
  requestedProviderId: string | undefined,
  alias: string | undefined,
  aliasCanonical: string | undefined
): RuntimeModelSummary | null {
  if (alias !== undefined && model.providerID === alias) {
    if (aliasCanonical === undefined) return null;
    return {
      providerId: aliasCanonical,
      modelId: model.id,
      name: model.name ?? model.id,
      variants: model.variants.map((variant) => variant.id),
      enabled: model.enabled,
      nativeStatus: model.status
    };
  }
  void requestedProviderId;
  return {
    providerId: model.providerID,
    modelId: model.id,
    name: model.name ?? model.id,
    variants: model.variants.map((variant) => variant.id),
    enabled: model.enabled,
    nativeStatus: model.status
  };
}

interface SelectionEvaluation {
  readonly selection: RuntimeModelSelection;
  /** A cold/missing observation may still settle within the bounded metadata window. */
  readonly wait: boolean;
}

function evaluateSelection(
  requested: { providerId: string; modelId: string; variant?: string },
  providers: readonly NativeProviderInfo[],
  models: readonly NativeModelInfo[],
  alias: string | undefined,
  metadataComplete: boolean
): SelectionEvaluation {
  const requestedModel: ModelSelection = {
    providerId: requested.providerId,
    modelId: requested.modelId,
    ...(requested.variant === undefined ? {} : { variant: requested.variant })
  };
  if (!metadataComplete) {
    return {
      selection: { requestedModel, status: 'unverified', reasonCode: 'metadata_unconfirmed' },
      wait: true
    };
  }
  const provider =
    (alias === undefined ? undefined : providers.find((item) => item.id === alias)) ??
    providers.find((item) => item.id === requested.providerId) ??
    providers.find((item) => item.canonical === requested.providerId);
  if (provider === undefined) {
    return {
      selection: { requestedModel, status: 'mismatch', reasonCode: 'provider_not_observed' },
      wait: true
    };
  }
  if (provider.canonical === undefined) {
    return {
      selection: { requestedModel, status: 'unverified', reasonCode: 'canonical_unverified' },
      wait: false
    };
  }
  if (provider.canonical !== requested.providerId) {
    return {
      selection: { requestedModel, status: 'mismatch', reasonCode: 'canonical_mismatch' },
      wait: false
    };
  }
  const model = models.find(
    (item) =>
      (item.providerID === provider.id ||
        item.providerID === requested.providerId ||
        (alias !== undefined && item.providerID === alias)) &&
      item.id === requested.modelId
  );
  if (model === undefined) {
    return {
      selection: { requestedModel, status: 'mismatch', reasonCode: 'model_not_observed' },
      wait: true
    };
  }
  if (!model.enabled) {
    return {
      selection: { requestedModel, status: 'mismatch', reasonCode: 'model_disabled' },
      wait: false
    };
  }
  if (requested.variant !== undefined) {
    if (model.variants.length === 0) {
      return {
        selection: { requestedModel, status: 'unverified', reasonCode: 'variant_unverified' },
        wait: true
      };
    }
    if (!model.variants.some((variant) => variant.id === requested.variant)) {
      return {
        selection: { requestedModel, status: 'mismatch', reasonCode: 'variant_not_observed' },
        wait: false
      };
    }
  }
  return { selection: { requestedModel, status: 'matched' }, wait: false };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class ModelInspectionService implements RuntimeModelInspectionService {
  readonly #processManager: OpenCodeProcessManager;
  readonly #runtimeId: string;
  readonly #dataRoot: string;
  readonly #secretReader: RuntimeSecretReader;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #now: () => string;
  readonly #fetchImpl: FetchLike | undefined;
  readonly #metadataTimeoutMs: number;
  readonly #metadataPollIntervalMs: number;
  readonly #isClosing: () => boolean;

  constructor(options: ModelInspectionOptions) {
    this.#processManager = options.processManager;
    this.#runtimeId = options.runtimeId;
    this.#dataRoot = options.dataRoot;
    this.#secretReader = options.secretReader;
    this.#authorizer = options.authorizer;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#fetchImpl = options.fetchImpl;
    this.#metadataTimeoutMs = options.metadataTimeoutMs ?? 10_000;
    this.#metadataPollIntervalMs = Math.max(1, options.metadataPollIntervalMs ?? 100);
    this.#isClosing = options.isClosing ?? (() => false);
  }

  async inspect(input: RuntimeModelInspectionRequest): Promise<RuntimeModelInspection> {
    if (input.runtimeId !== this.#runtimeId) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The model-inspection request selected a different runtime installation.',
        'runtime_id_mismatch'
      );
    }
    const runtimeId = uuid(input.runtimeId, 'runtimeId');
    const scopeId = uuid(input.scopeId, 'scopeId');
    const directory = workspace(input.workspaceDirectory);
    const providerId =
      input.providerId === undefined ? undefined : identifier(input.providerId, 'providerId');
    if (
      providerId !== undefined &&
      (providerId.startsWith('inspect-') || providerId.startsWith('owned-'))
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Generated owned provider aliases are not canonical provider ids.',
        'invalid_request'
      );
    }
    const modelId = input.modelId === undefined ? undefined : identifier(input.modelId, 'modelId');
    const variant = input.variant === undefined ? undefined : identifier(input.variant, 'variant');
    const credentialId =
      input.credentialId === undefined ? undefined : uuid(input.credentialId, 'credentialId');

    if (credentialId !== undefined && providerId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'credentialId' requires 'providerId'.",
        'invalid_request'
      );
    }
    if (modelId !== undefined && providerId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'modelId' requires 'providerId'.",
        'invalid_request'
      );
    }
    if (variant !== undefined && modelId === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        "'variant' requires 'modelId'.",
        'invalid_request'
      );
    }

    this.#authorizer.authorize('model.inspect', {
      actor: 'local-owner',
      runtimeId,
      workspaceDirectory: directory,
      scopeId,
      ...(credentialId === undefined ? {} : { credentialId }),
      ...(providerId === undefined ? {} : { providerId }),
      ...(modelId === undefined ? {} : { modelId }),
      ...(variant === undefined ? {} : { variant })
    });

    let credentialVersion: number | undefined;
    let secretValue: string | undefined;
    if (credentialId !== undefined) {
      const secret = await this.#secretReader.read(
        { actor: 'local-owner', purpose: 'credential-check', scopeId },
        credentialId
      );
      credentialVersion = secret.version;
      secretValue = secret.value;
    }

    const snapshotHash = stableHash({
      inspection: true,
      runtimeId,
      scopeId,
      providerId: providerId ?? null,
      modelId: modelId ?? null,
      variant: variant ?? null,
      credentialId: credentialId ?? null,
      credentialVersion: credentialVersion ?? null
    });
    const alias =
      providerId === undefined ? undefined : `inspect-${snapshotHash.slice(0, 16)}`;
    const root = path.join(this.#dataRoot, 'runtime', runtimeId, 'inspect', scopeId, snapshotHash);
    const configDir = path.join(root, 'config');
    const dataDir = path.join(root, 'data');
    const stateDir = path.join(root, 'state');
    const cacheDir = path.join(root, 'cache');
    for (const dir of [configDir, dataDir, stateDir, cacheDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const configPath = path.join(configDir, 'opencode', 'opencode.jsonc');
    mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const config: Record<string, unknown> = {
      $schema: 'https://opencode.ai/config.json'
    };
    if (alias !== undefined && providerId !== undefined) {
      config.providers = {
        [alias]: {
          canonical: providerId,
          ...(secretValue === undefined ? {} : { env: [SECRET_ENV_NAME] }),
          ...(modelId === undefined ? {} : { models: { [modelId]: {} } })
        }
      };
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

    let lease: ManagedProcessLease | undefined;
    try {
      lease = await this.#processManager.acquire({
        scopeId,
        snapshotHash,
        configDir,
        dataDir,
        stateDir,
        cacheDir,
        ...(secretValue === undefined ? {} : { secretEnv: { [SECRET_ENV_NAME]: secretValue } })
      });
      const client = new OpenCodeHttpClient({
        baseUrl: `http://127.0.0.1:${lease.process.port}`,
        password: lease.process.password,
        ...(this.#fetchImpl === undefined ? {} : { fetchImpl: this.#fetchImpl })
      });
      const requested =
        modelId === undefined
          ? undefined
          : {
              providerId: providerId!,
              modelId,
              ...(variant === undefined ? {} : { variant })
            };
      const deadline = Date.now() + this.#metadataTimeoutMs;
      for (;;) {
        if (this.#isClosing()) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'The native runtime module is closing.',
            'runtime_module_closed'
          );
        }
        const [providersResult, modelsResult] = await Promise.allSettled([
          client.listProviders(directory),
          client.listModels(directory)
        ]);
        const metadataComplete =
          providersResult.status === 'fulfilled' && modelsResult.status === 'fulfilled';
        const nativeProviders =
          providersResult.status === 'fulfilled' ? providersResult.value : [];
        const nativeModels = modelsResult.status === 'fulfilled' ? modelsResult.value : [];
        const aliasCanonical = nativeProviders.find((provider) => provider.id === alias)?.canonical;
        const visibleProviders = nativeProviders
          .map((provider) => providerSummary(provider, providerId, alias))
          .filter((provider): provider is RuntimeProviderSummary => provider !== null)
          .filter(
            (provider) =>
              providerId === undefined ||
              provider.providerId === providerId ||
              provider.canonicalProviderId === providerId
          )
          .filter(
            (provider, index, all) =>
              all.findIndex((item) => item.providerId === provider.providerId) === index
          );
        const visibleModels = nativeModels
          .map((model) => modelSummary(model, providerId, alias, aliasCanonical))
          .filter((model): model is RuntimeModelSummary => model !== null)
          .filter((model) => providerId === undefined || model.providerId === providerId)
          .filter(
            (model, index, all) =>
              all.findIndex(
                (item) => item.providerId === model.providerId && item.modelId === model.modelId
              ) === index
          );
        let selection: RuntimeModelSelection | undefined;
        let waitForCold = false;
        if (requested !== undefined) {
          const evaluated = evaluateSelection(
            requested,
            nativeProviders,
            nativeModels,
            alias,
            metadataComplete
          );
          selection = evaluated.selection;
          waitForCold = evaluated.wait;
        }
        if (!waitForCold || Date.now() >= deadline) {
          if (selection !== undefined && waitForCold && selection.status === 'mismatch') {
            selection = {
              requestedModel: selection.requestedModel,
              status: 'unverified',
              reasonCode: 'metadata_unconfirmed'
            };
          }
          return {
            contractVersion: WORKBENCH_CONTRACT_VERSION,
            runtimeId,
            checkedAt: this.#now(),
            status: metadataComplete ? 'observed' : 'unconfirmed',
            providers: visibleProviders,
            models: visibleModels,
            ...(selection === undefined ? {} : { selection })
          };
        }
        await wait(this.#metadataPollIntervalMs);
      }
    } finally {
      await lease?.release();
    }
  }
}

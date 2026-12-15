import { realpathSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  CredentialVariable,
  ExecutableInstallation,
  RuntimeCredentials
} from '@botiverse/oar';

import {
  SIDERA_CONTRACT_VERSION,
  type ModelSelection,
  type RuntimeAuthorizer,
  type RuntimeModelInspection,
  type RuntimeModelInspectionRequest,
  type RuntimeModelInspectionService,
  type RuntimeModelSelection,
  type RuntimeModelSummary,
  type RuntimeProviderSummary,
  type RuntimeSecretReader
} from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import type { RuntimeStore } from '../store.js';
import {
  createDefaultOarRuntimeAdapter,
  normalizeModelInputModalities,
  type OarListModelsResult,
  type OarModelEntry,
  type OarRuntimeAdapter
} from './adapter.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  stripLeadingV,
  type OarRuntimeCatalogEntry,
  type OarRuntimeKind
} from './catalog.js';
import {
  resolveOarRuntimeEnvironment,
  type OarRuntimeEnvironmentOptions
} from './environment.js';
import { normalizeOarModelIdentity } from './native-status-service.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_INSPECTION_TIMEOUT_MS = 15_000;
const DEFAULT_ANTIGRAVITY_INSPECTION_TIMEOUT_MS = 30_000;

const PROVIDER_ENV_ALIASES: Readonly<Record<string, readonly string[]>> = {
  google: ['google', 'gemini'],
  gemini: ['gemini', 'google'],
  xai: ['xai', 'grok'],
  grok: ['grok', 'xai'],
  moonshot: ['moonshot', 'moonshotai'],
  moonshotai: ['moonshotai', 'moonshot'],
  together: ['together', 'togetherai'],
  togetherai: ['togetherai', 'together'],
  'opencode-go': ['opencode-go', 'opencode']
};

export interface OarModelInspectionServiceOptions extends OarRuntimeEnvironmentOptions {
  readonly store: RuntimeStore;
  readonly authorizer?: RuntimeAuthorizer;
  readonly secretReader?: RuntimeSecretReader;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly timeoutMs?: number;
  readonly now?: () => string;
}

const FAIL_CLOSED_AUTHORIZER: RuntimeAuthorizer = {
  authorize() {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Model metadata inspection is not authorized.',
      'runtime_preparation_denied'
    );
  }
};

function assertUuid(value: string, field: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_request'
    );
  }
  return value;
}

function assertIdentifier(value: string, field: string): string {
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

function resolveWorkspaceDirectory(value: string): string {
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

export function selectCredentialEnvName(
  credentials: RuntimeCredentials | undefined,
  catalog: OarRuntimeCatalogEntry,
  providerId: string
): string | undefined {
  const secretVars = (credentials?.env ?? []).filter(
    (item): item is CredentialVariable =>
      item.secret === true && (item.purpose === 'api_key' || item.purpose === 'token')
  );
  if (secretVars.length === 0) return undefined;

  const aliases = PROVIDER_ENV_ALIASES[providerId] ?? [providerId];
  for (const candidateProvider of aliases) {
    const apiKey = secretVars.find(
      (item) => item.provider === candidateProvider && item.purpose === 'api_key'
    );
    if (apiKey !== undefined) return apiKey.name;
    const token = secretVars.find(
      (item) => item.provider === candidateProvider && item.purpose === 'token'
    );
    if (token !== undefined) return token.name;
  }

  if (credentials?.scope === 'single_account' && providerId === catalog.defaultProviderId) {
    const primary =
      secretVars.find((item) => item.purpose === 'api_key') ?? secretVars[0];
    return primary?.name;
  }

  const generic = secretVars.find((item) => item.provider === undefined);
  return generic?.name;
}

function evaluateSelection(
  requested: ModelSelection,
  models: readonly RuntimeModelSummary[],
  rawEntries: readonly { readonly providerId: string; readonly modelId: string; readonly entry: OarModelEntry }[]
): RuntimeModelSelection {
  const providerObserved = rawEntries.some((item) => item.providerId === requested.providerId);
  if (!providerObserved) {
    return {
      requestedModel: requested,
      status: 'mismatch',
      reasonCode: 'provider_not_observed'
    };
  }
  const matched = rawEntries.find(
    (item) => item.providerId === requested.providerId && item.modelId === requested.modelId
  );
  if (matched === undefined) {
    return {
      requestedModel: requested,
      status: 'mismatch',
      reasonCode: 'model_not_observed'
    };
  }
  const summary = models.find(
    (item) => item.providerId === requested.providerId && item.modelId === requested.modelId
  );
  if (!summary || !summary.enabled) {
    return {
      requestedModel: requested,
      status: 'mismatch',
      reasonCode: 'model_disabled'
    };
  }
  if (requested.variant !== undefined) {
    if (matched.entry.effortUnavailableReason !== undefined || summary.variants.length === 0) {
      return {
        requestedModel: requested,
        status: 'unverified',
        reasonCode: 'variant_unverified'
      };
    }
    if (!summary.variants.includes(requested.variant)) {
      return {
        requestedModel: requested,
        status: 'mismatch',
        reasonCode: 'variant_not_observed'
      };
    }
  }
  return { requestedModel: requested, status: 'matched' };
}

/**
 * Unified OAR model inspection service across all 14 executable runtimes.
 *
 * Authorization (`model.inspect`) runs before any secret read or OAR query.
 * When `credentialId` is supplied, the secret is read with purpose
 * `'credential-check'` and injected solely into the ephemeral `listModels`
 * environment overlay—never persisted to disk, logs, errors, or public DTOs.
 */
export class OarModelInspectionService implements RuntimeModelInspectionService {
  readonly #options: OarModelInspectionServiceOptions;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #adapter: OarRuntimeAdapter;
  readonly #timeoutMs: number;
  readonly #now: () => string;
  readonly #inFlight = new Set<Promise<unknown>>();
  #closing = false;

  constructor(options: OarModelInspectionServiceOptions) {
    this.#options = options;
    this.#authorizer = options.authorizer ?? FAIL_CLOSED_AUTHORIZER;
    this.#adapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_INSPECTION_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  async dispose(): Promise<void> {
    this.#closing = true;
    await Promise.allSettled([...this.#inFlight]);
  }

  async inspect(input: RuntimeModelInspectionRequest): Promise<RuntimeModelInspection> {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime module is closing and does not accept model inspection requests.',
        'runtime_module_closed'
      );
    }
    const task = this.#inspect(input);
    this.#inFlight.add(task);
    try {
      return await task;
    } finally {
      this.#inFlight.delete(task);
    }
  }

  async #inspect(input: RuntimeModelInspectionRequest): Promise<RuntimeModelInspection> {
    const runtimeId = assertUuid(input.runtimeId, 'runtimeId');
    const scopeId = assertUuid(input.scopeId, 'scopeId');
    const directory = resolveWorkspaceDirectory(input.workspaceDirectory);
    const providerId =
      input.providerId === undefined ? undefined : assertIdentifier(input.providerId, 'providerId');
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
    const modelId =
      input.modelId === undefined ? undefined : assertIdentifier(input.modelId, 'modelId');
    const variant =
      input.variant === undefined ? undefined : assertIdentifier(input.variant, 'variant');
    const credentialId =
      input.credentialId === undefined ? undefined : assertUuid(input.credentialId, 'credentialId');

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

    const installation = this.#options.store.getInstallation(runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime installation '${runtimeId}' is not registered.`,
        'runtime_not_registered'
      );
    }
    if (!isOarRuntimeKind(installation.kind)) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not supported for model inspection.`,
        'unsupported_runtime_kind'
      );
    }

    const kind: OarRuntimeKind = installation.kind;
    const catalog = getOarRuntimeCatalogEntry(kind)!;

    const versionFailure = evaluateOarVersionFloor(kind, installation.version);
    if (versionFailure !== null) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        versionFailure.reason,
        versionFailure.reasonCode
      );
    }

    if (installation.capabilities.metadata?.reasonCode === 'pi_sdk_dependency_missing') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Pi optional RPC SDK packages are not installed in this host.',
        'pi_sdk_dependency_missing'
      );
    }

    const envInfo = resolveOarRuntimeEnvironment(kind, this.#options);
    if (envInfo.opencodeDbUnsupported) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'OPENCODE_DB overrides are not supported for model inspection.',
        'native_db_override_unsupported'
      );
    }

    let injectedSecret: { readonly envVarName: string; readonly value: string } | undefined;
    if (credentialId !== undefined) {
      if (!catalog.supportsIsolatedCredentialInspection) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${catalog.displayName}' does not support project-isolated credential model inspection.`,
          'credential_inspection_unsupported'
        );
      }
      if (this.#options.secretReader === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Secret reader is not configured for credential-backed model inspection.',
          'secret_reader_unavailable'
        );
      }
      const credentials = await this.#adapter.credentialsOf(kind);
      const envVarName = selectCredentialEnvName(credentials, catalog, providerId!);
      if (envVarName === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${catalog.displayName}' has no declared secret environment variable for provider '${providerId}'.`,
          'credential_env_unsupported'
        );
      }
      const secret = await this.#options.secretReader.read(
        { actor: 'local-owner', purpose: 'credential-check', scopeId },
        credentialId
      );
      injectedSecret = { envVarName, value: secret.value };
    }

    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The runtime module is closing.',
        'runtime_module_closed'
      );
    }

    const oarInstallation: ExecutableInstallation = {
      kind: 'available',
      via: 'executable',
      command: installation.executablePath,
      version: stripLeadingV(installation.version)
    };

    const requested: ModelSelection | undefined =
      modelId === undefined
        ? undefined
        : {
            providerId: providerId!,
            modelId,
            ...(variant === undefined ? {} : { variant })
          };

    let scratchRoot: string | undefined;
    let listCwd = directory;
    let queryEnv: Record<string, string> = { ...envInfo.env };
    let result: OarListModelsResult | undefined;
    try {
      if (injectedSecret !== undefined) {
        scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), `wb-oar-inspect-${kind}-`));
        await fs.chmod(scratchRoot, 0o700);
        const scratchCwd = path.join(scratchRoot, 'cwd');
        const scratchHome = path.join(scratchRoot, 'home');
        const scratchTmp = path.join(scratchRoot, 'tmp');
        const xdgConfig = path.join(scratchRoot, 'xdg-config');
        const xdgCache = path.join(scratchRoot, 'xdg-cache');
        const xdgState = path.join(scratchRoot, 'xdg-state');
        const xdgData = path.join(scratchRoot, 'xdg-data');
        const runtimeDirs = [scratchCwd, scratchHome, scratchTmp, xdgConfig, xdgCache, xdgState, xdgData];
        if (kind === 'claude') runtimeDirs.push(path.join(scratchRoot, 'claude-config'));
        if (kind === 'pi') runtimeDirs.push(path.join(scratchRoot, 'pi-agent'));
        if (kind === 'bottega') runtimeDirs.push(path.join(scratchRoot, 'bottega-home'));
        for (const dir of runtimeDirs) {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        }
        listCwd = scratchCwd;
        queryEnv = {
          PATH: envInfo.env.PATH ?? '',
          HOME: scratchHome,
          TMPDIR: scratchTmp,
          LANG: 'C',
          LC_ALL: 'C',
          XDG_CONFIG_HOME: xdgConfig,
          XDG_CACHE_HOME: xdgCache,
          XDG_STATE_HOME: xdgState,
          XDG_DATA_HOME: xdgData,
          ...(kind === 'opencode' ? { OPENCODE_CONFIG_PROJECT_DISABLE: '1' } : {}),
          ...(kind === 'claude' ? { CLAUDE_CONFIG_DIR: path.join(scratchRoot, 'claude-config') } : {}),
          ...(kind === 'pi'
            ? {
                PI_CODING_AGENT_DIR: path.join(scratchRoot, 'pi-agent'),
                OAR_PI_AGENT_DIR: path.join(scratchRoot, 'pi-agent')
              }
            : {}),
          ...(kind === 'bottega' ? { BOTTEGA_HOME: path.join(scratchRoot, 'bottega-home') } : {}),
          [injectedSecret.envVarName]: injectedSecret.value
        };
      }

      const timeoutMs =
        this.#options.timeoutMs === undefined && kind === 'antigravity'
          ? Math.max(this.#timeoutMs, DEFAULT_ANTIGRAVITY_INSPECTION_TIMEOUT_MS)
          : this.#timeoutMs;
      result = await this.#adapter.listModels(kind, oarInstallation, {
        cwd: listCwd,
        env: queryEnv,
        timeoutMs
      });
    } catch {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        runtimeId,
        checkedAt: this.#now(),
        status: 'unconfirmed',
        providers: [],
        models: [],
        ...(requested === undefined
          ? {}
          : {
              selection: {
                requestedModel: requested,
                status: 'unverified',
                reasonCode: 'metadata_unconfirmed'
              }
            })
      };
    } finally {
      if (scratchRoot !== undefined) {
        await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (result === undefined || result.kind === 'unsupported') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        runtimeId,
        checkedAt: this.#now(),
        status: 'unsupported',
        providers: [],
        models: [],
        ...(requested === undefined
          ? {}
          : {
              selection: {
                requestedModel: requested,
                status: 'unverified',
                reasonCode: result?.code ?? 'model_inspection_unsupported'
              }
            })
      };
    }

    if (result.kind === 'unauthenticated') {
      return {
        contractVersion: SIDERA_CONTRACT_VERSION,
        runtimeId,
        checkedAt: this.#now(),
        status: 'unconfirmed',
        providers: [],
        models: [],
        ...(requested === undefined
          ? {}
          : {
              selection: {
                requestedModel: requested,
                status: 'unverified',
                reasonCode: 'native_unauthenticated'
              }
            })
      };
    }

    const normalizedEntries = result.models.map((entry) => ({
      ...normalizeOarModelIdentity(entry, catalog.defaultProviderId),
      entry
    }));

    const providerMap = new Map<
      string,
      {
        readonly providerId: string;
        readonly canonicalProviderId: string;
        readonly name: string;
        hasEnabledModel: boolean;
      }
    >();
    const modelMap = new Map<string, RuntimeModelSummary>();

    for (const item of normalizedEntries) {
      if (providerId !== undefined && item.providerId !== providerId) continue;
      const enabled = item.entry.disabled === undefined;
      const existingProvider = providerMap.get(item.providerId);
      if (existingProvider === undefined) {
        providerMap.set(item.providerId, {
          providerId: item.providerId,
          canonicalProviderId: item.providerId,
          name: item.entry.provider?.displayName ?? item.providerId,
          hasEnabledModel: enabled
        });
      } else if (enabled) {
        existingProvider.hasEnabledModel = true;
      }
      const key = `${item.providerId}\0${item.modelId}`;
      if (!modelMap.has(key)) {
        const input = normalizeModelInputModalities(item.entry.input);
        modelMap.set(key, {
          providerId: item.providerId,
          modelId: item.modelId,
          name: item.entry.displayName ?? item.modelId,
          variants: item.entry.effortLevels ? [...item.entry.effortLevels] : [],
          enabled,
          nativeStatus: enabled ? 'active' : 'disabled',
          ...(input === undefined ? {} : { input })
        });
      }
    }

    const providers: RuntimeProviderSummary[] = [...providerMap.values()].map((item) => ({
      providerId: item.providerId,
      canonicalProviderId: item.canonicalProviderId,
      name: item.name,
      activation: item.hasEnabledModel ? 'enabled' : 'disabled'
    }));
    const models = [...modelMap.values()];
    const selection =
      requested === undefined ? undefined : evaluateSelection(requested, models, normalizedEntries);

    return {
      contractVersion: SIDERA_CONTRACT_VERSION,
      runtimeId,
      checkedAt: this.#now(),
      status: 'observed',
      providers,
      models,
      ...(selection === undefined ? {} : { selection })
    };
  }
}

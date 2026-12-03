import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import type {
  AvailableInstallation,
  McpServer,
  RefusedSessionOptions,
  ServedMcpTools,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions
} from '@botiverse/oar';

import type {
  McpPin,
  ModelSelection,
  NativeSessionRef,
  RuntimeAuthSource,
  RuntimeAuthorizer,
  RuntimeInstallation,
  RuntimeNativeSession,
  RuntimeNativeSessionService,
  RuntimePreparation,
  RuntimePreparationRequest,
  RuntimePreparationResource,
  RuntimePreparationResourceSnapshot,
  RuntimePreparationResources,
  RuntimeResourceReader,
  RuntimeSecretReader,
  RuntimeSessionMoveSubmission,
  RuntimeSessionMoveVerification,
  RuntimeSessionMoveVerificationRequest,
  RuntimeSessionPermissionPolicy,
  RuntimeSessionPermissionReceipt,
  RuntimeSessionPermissionUpdate,
  SkillPin
} from '../contracts.js';
import { RuntimeModuleError } from '../errors.js';
import {
  validateMcpDefinition,
  validateSkillPackage,
  type McpDefinition,
  type ValidatedMcpDefinition,
  type ValidatedSkillPackage
} from '../resource-content.js';
import type {
  RuntimePreparationRow,
  RuntimeSessionRow,
  RuntimeStore
} from '../store.js';
import {
  classifyOarError,
  createDefaultOarRuntimeAdapter,
  formatOarModelSelection,
  type OarRuntimeAdapter
} from './adapter.js';
import {
  evaluateOarVersionFloor,
  getOarRuntimeCatalogEntry,
  isOarRuntimeKind,
  stripLeadingV,
  type OarRuntimeKind
} from './catalog.js';
import {
  resolveOarRuntimeEnvironment,
  type OarRuntimeEnvironmentOptions
} from './environment.js';
import { selectCredentialEnvName } from './model-inspection-service.js';
import {
  WORKBENCH_SKILLS_MCP_SERVER_NAME,
  buildRoleSkillSystemPrompt,
  extractSkillFrontmatterMetadata,
  startRoleSkillMcpServer,
  type PreparedRoleSkill
} from './skill-mcp-server.js';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OAR_DELIVERY_VERSION = 'oar-mcp-skills-v1';
const RESERVED_MCP_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString'
]);

function assertUuid(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `'${field}' must be a UUID.`,
      'invalid_runtime_id'
    );
  }
}

export function accessibleWorkspace(directory: string): string {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must be an absolute path.',
      'workspace_not_absolute'
    );
  }
  try {
    if (!statSync(directory).isDirectory()) throw new Error('not a directory');
    return realpathSync(directory);
  } catch {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The workspace directory must exist and be accessible.',
      'workspace_unavailable'
    );
  }
}

export function agentIdFor(scopeId: string): string {
  return `workbench-${scopeId}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right, 'en'));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

export function stableHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

/**
 * Shared fail-closed capability gate enforced before any FS/DB/secret/spawn
 * side effects on prepare, createSession, or live session open/resume.
 */
export function assertExecutionSupported(installation: RuntimeInstallation): void {
  const session = installation.capabilities.session;
  if (session?.status === 'unsupported') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected installation does not support native execution.',
      session.reasonCode ?? 'execution_unsupported'
    );
  }
  const execution = installation.capabilities.execution;
  if (execution?.status === 'unsupported') {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'The selected installation does not support native execution.',
      execution.reasonCode ?? 'execution_unsupported'
    );
  }
  if (!isOarRuntimeKind(installation.kind)) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      `Runtime kind '${installation.kind}' is not supported by this build.`,
      'unsupported_runtime_kind'
    );
  }
  const versionFailure = evaluateOarVersionFloor(installation.kind, installation.version);
  if (versionFailure !== null) {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      versionFailure.reason,
      versionFailure.reasonCode
    );
  }
}

interface PreparedOarContext {
  readonly preparationId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly kind: OarRuntimeKind;
  readonly executablePath: string;
  readonly version: string;
  readonly workspaceDirectory: string;
  readonly authSource: RuntimeAuthSource;
  readonly model: ModelSelection;
  readonly oarModel: string;
  readonly oarEffort?: string;
  readonly agentId: string;
  readonly snapshotHash: string;
  readonly appendSystemPrompt?: string;
  /** In-memory environment map (may hold secrets; never persisted or logged). */
  readonly env: Readonly<Record<string, string | null>>;
  /** In-memory OAR MCP server entries (may hold resolved credentials; never persisted). */
  readonly mcpServers: readonly McpServer[];
  readonly skills: readonly PreparedRoleSkill[];
  readonly refusedSessionOptions: RefusedSessionOptions;
}

export interface OarLiveSessionHandle {
  readonly nativeSessionId: string;
  readonly runtimeId: string;
  readonly scopeId: string;
  readonly preparationId: string;
  readonly kind: OarRuntimeKind;
  readonly directory: string;
  readonly session: Session;
  readonly skillServer?: ServedMcpTools;
  exited: boolean;
  disposed: boolean;
  dispose(): Promise<void>;
}

export interface OarNativeSessionServiceOptions extends OarRuntimeEnvironmentOptions {
  readonly store: RuntimeStore;
  readonly dataRoot: string;
  readonly secretReader: RuntimeSecretReader;
  readonly resourceReader?: RuntimeResourceReader;
  readonly authorizer: RuntimeAuthorizer;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

function validatePinnedResourceRefs(
  skills: readonly SkillPin[],
  mcp: readonly McpPin[]
): readonly {
  readonly resourceId: string;
  readonly revision: number;
  readonly digest: string;
  readonly kind: 'skill' | 'mcp';
}[] {
  const refs: Array<{
    readonly resourceId: string;
    readonly revision: number;
    readonly digest: string;
    readonly kind: 'skill' | 'mcp';
  }> = [];
  for (const pin of skills) {
    if (
      typeof pin.resourceId !== 'string' ||
      !UUID_PATTERN.test(pin.resourceId) ||
      typeof pin.revision !== 'number' ||
      !Number.isInteger(pin.revision) ||
      pin.revision < 1 ||
      typeof pin.digest !== 'string' ||
      pin.digest.trim() === ''
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A selected resource pin is missing required identity or digest data.',
        'resource_pin_invalid'
      );
    }
    refs.push({
      resourceId: pin.resourceId,
      revision: pin.revision,
      digest: pin.digest,
      kind: 'skill'
    });
  }
  for (const pin of mcp) {
    if (
      typeof pin.resourceId !== 'string' ||
      !UUID_PATTERN.test(pin.resourceId) ||
      typeof pin.revision !== 'number' ||
      !Number.isInteger(pin.revision) ||
      pin.revision < 1 ||
      typeof pin.digest !== 'string' ||
      pin.digest.trim() === ''
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'A selected resource pin is missing required identity or digest data.',
        'resource_pin_invalid'
      );
    }
    refs.push({
      resourceId: pin.resourceId,
      revision: pin.revision,
      digest: pin.digest,
      kind: 'mcp'
    });
  }
  return refs;
}

function mcpHasCredentials(definition: McpDefinition): boolean {
  if (definition.transport === 'stdio') {
    return Object.keys(definition.environment ?? {}).length > 0;
  }
  return Object.keys(definition.headers ?? {}).length > 0;
}

function toAvailableInstallation(installation: RuntimeInstallation): AvailableInstallation {
  return {
    kind: 'available',
    via: 'executable',
    command: installation.executablePath,
    version: stripLeadingV(installation.version)
  };
}

function buildControlledSessionEnv(
  kind: OarRuntimeKind,
  resolvedEnv: Readonly<Record<string, string>>,
  hasStdioMcp: boolean,
  secretEntry?: readonly [string, string]
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  // Pi's stdio MCP transport re-inherits the host environment and refuses
  // explicit `null` removals when combined with stdio mcpServers.
  if (!(kind === 'pi' && hasStdioMcp)) {
    for (const key of Object.keys(process.env)) {
      result[key] = null;
    }
  }
  for (const [key, value] of Object.entries(resolvedEnv)) {
    result[key] = value;
  }
  if (secretEntry !== undefined) {
    result[secretEntry[0]] = secretEntry[1];
  }
  return result;
}

function sessionFromRow(row: RuntimeSessionRow): RuntimeNativeSession {
  return {
    nativeSessionId: row.nativeSessionId,
    authSource: row.authSource === 'native_current' ? 'native_current' : 'workbench_credential',
    runtimeId: row.runtimeId,
    scopeId: row.scopeId,
    snapshotHash: row.snapshotHash,
    directory: row.directory,
    model: row.model,
    agentId: row.agentId,
    title: row.title,
    createdAt: row.createdAt,
    status: row.state === 'ready' ? 'ready' : 'unverified'
  };
}

/**
 * Unified OAR session service backing all 14 executable CLI runtimes through
 * `@botiverse/oar@0.143.0` (`Session` + `serveMcpTools`), while preserving
 * `RuntimeStore` durability, authorization-first checks, in-memory secret
 * isolation, and bounded `dispose()`.
 */
export class OarNativeSessionService implements RuntimeNativeSessionService {
  readonly #store: RuntimeStore;
  readonly #dataRoot: string;
  readonly #secretReader: RuntimeSecretReader;
  readonly #resourceReader: RuntimeResourceReader | undefined;
  readonly #authorizer: RuntimeAuthorizer;
  readonly #oarAdapter: OarRuntimeAdapter;
  readonly #envOptions: OarRuntimeEnvironmentOptions;
  readonly #now: () => string;
  readonly #idFactory: () => string;
  readonly #preparations = new Map<string, PreparedOarContext>();
  readonly #liveSessions = new Map<string, OarLiveSessionHandle>();
  readonly #inFlight = new Set<{ readonly promise: Promise<void>; readonly resolve: () => void }>();
  #closing = false;
  #disposePromise: Promise<void> | undefined;

  constructor(options: OarNativeSessionServiceOptions) {
    this.#store = options.store;
    this.#dataRoot = options.dataRoot;
    this.#secretReader = options.secretReader;
    this.#resourceReader = options.resourceReader;
    this.#authorizer = options.authorizer;
    this.#oarAdapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();
    this.#envOptions = options;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  get dataRoot(): string {
    return this.#dataRoot;
  }

  #assertOpen(): void {
    if (this.#closing) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native runtime module is closing.',
        'runtime_closed'
      );
    }
  }

  async #track<T>(fn: () => Promise<T>): Promise<T> {
    this.#assertOpen();
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    const entry = { promise, resolve };
    this.#inFlight.add(entry);
    try {
      return await fn();
    } finally {
      this.#inFlight.delete(entry);
      resolve();
    }
  }

  async prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    return this.#track(() => this.#prepare(request));
  }

  async #prepare(request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    assertUuid(request.runtimeId, 'runtimeId');
    assertUuid(request.scopeId, 'scopeId');
    if (request.settings.scopeId !== undefined && request.settings.scopeId !== request.scopeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The resolved settings scope does not match the preparation scope.',
        'scope_mismatch'
      );
    }
    const workspaceDirectory = accessibleWorkspace(request.workspaceDirectory);
    const hasResources = request.settings.skills.length > 0 || request.settings.mcp.length > 0;
    const resourceRefs = hasResources
      ? validatePinnedResourceRefs(request.settings.skills, request.settings.mcp)
      : [];

    this.#authorizer.authorize('prepare', {
      actor: 'local-owner',
      scopeId: request.scopeId,
      runtimeId: request.runtimeId,
      workspaceDirectory,
      roleRevision: request.settings.roleRevision,
      resourceRefs
    });

    const installation = this.#store.getInstallation(request.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(installation);
    const kind = installation.kind as OarRuntimeKind;
    const catalog = getOarRuntimeCatalogEntry(kind);
    if (!catalog) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Runtime kind '${installation.kind}' is not supported by this build.`,
        'unsupported_runtime_kind'
      );
    }

    const model = request.settings.model;
    if (!model) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'An explicit model is required before native preparation.',
        'missing_model'
      );
    }

    const authSource: RuntimeAuthSource =
      request.settings.authSource === 'native_current'
        ? 'native_current'
        : 'workbench_credential';
    const credentialIds = request.settings.credentialIds ?? [];
    if (authSource === 'native_current') {
      if (credentialIds.length > 0) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Native-current preparation cannot be combined with a Workbench model credential.',
          'auth_source_conflict'
        );
      }
    } else {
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
          'A provider accepts exactly one credential binding.',
          'credential_ambiguous'
        );
      }
      assertUuid(credentialIds[0]!, 'credentialId');
    }

    const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
    if (
      kind === 'opencode' &&
      authSource === 'native_current' &&
      resolvedEnv.opencodeDbUnsupported === true
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'OPENCODE_DB overrides are not supported for native-current execution; refusing to use a different account store.',
        'native_db_override_unsupported'
      );
    }

    const availableInstallation = toAvailableInstallation(installation);
    const sessionCaps: SessionCapabilityDeclaration = await this.#oarAdapter.sessionCapabilities(
      kind,
      availableInstallation
    );
    const refused: RefusedSessionOptions =
      this.#oarAdapter.refusedSessionOptions !== undefined
        ? await this.#oarAdapter.refusedSessionOptions(kind, availableInstallation)
        : (sessionCaps.refusedSessionOptions ?? {});
    const mcpTransports = new Set(sessionCaps.mcpTransports ?? []);

    // Validate and check compatibility for mounted Skills & MCP BEFORE reading secrets.
    const preparedSkills: PreparedRoleSkill[] = [];
    const validatedMcps: Array<{
      readonly pin: McpPin;
      readonly validated: ValidatedMcpDefinition;
    }> = [];

    if (hasResources) {
      if (!this.#resourceReader) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Selected resources require a host resource reader.',
          'resource_reader_unavailable'
        );
      }
      let readResult;
      try {
        readResult = await this.#resourceReader.read(
          {
            actor: 'local-owner',
            runtimeId: request.runtimeId,
            scopeId: request.scopeId,
            roleRevision: request.settings.roleRevision
          },
          {
            skills: request.settings.skills,
            mcp: request.settings.mcp
          }
        );
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'A selected resource could not be read with its exact pinned identity.',
          'resource_read_failed'
        );
      }

      if (readResult.skills.length !== request.settings.skills.length) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The host resource reader returned a different number of skills than pinned.',
          'resource_read_failed'
        );
      }
      if (readResult.mcp.length !== request.settings.mcp.length) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The host resource reader returned a different number of MCP definitions than pinned.',
          'resource_read_failed'
        );
      }

      const seenSkills = new Set<string>();
      for (const item of readResult.skills) {
        let validated: ValidatedSkillPackage;
        try {
          validated = validateSkillPackage({
            format: 'workbench-skill-v1',
            files: item.package.files
          });
        } catch {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned skill package failed validation.',
            'resource_read_failed'
          );
        }
        if (validated.manifest.packageHash !== item.pin.digest) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned skill package digest did not match the validated content.',
            'resource_read_failed'
          );
        }
        const filesMap = new Map(validated.files.map((file) => [file.path, file] as const));
        const skillMd = filesMap.get('SKILL.md')?.content ?? '';
        const meta = extractSkillFrontmatterMetadata(skillMd, item.pin.name);
        if (seenSkills.has(meta.name)) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Duplicate mounted skill name '${meta.name}'.`,
            'duplicate_skill_name'
          );
        }
        seenSkills.add(meta.name);
        preparedSkills.push({
          resourceId: item.pin.resourceId!,
          revision: item.pin.revision!,
          name: meta.name,
          description: meta.description,
          sourceDigest: validated.manifest.packageHash,
          files: filesMap
        });
      }

      const seenMcps = new Set<string>();
      for (const item of readResult.mcp) {
        let validated: ValidatedMcpDefinition;
        try {
          validated = validateMcpDefinition(item.definition.definition);
        } catch {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned MCP definition failed validation.',
            'resource_read_failed'
          );
        }
        if (validated.digest !== item.pin.digest) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            'A pinned MCP definition digest did not match the validated content.',
            'resource_read_failed'
          );
        }
        const name = item.pin.name.trim();
        if (
          name === '' ||
          RESERVED_MCP_NAMES.has(name) ||
          seenMcps.has(name) ||
          (preparedSkills.length > 0 && name === WORKBENCH_SKILLS_MCP_SERVER_NAME)
        ) {
          throw new RuntimeModuleError(
            'runtime_unavailable',
            `Invalid or duplicate MCP server name '${name}'.`,
            'mcp_server_name_invalid'
          );
        }
        seenMcps.add(name);
        validatedMcps.push({ pin: item.pin, validated });
      }
    }

    // Fail-closed capability checks for enabled MCPs and mounted Skills.
    const enabledMcps = validatedMcps.filter((item) => item.validated.definition.enabled);
    for (const item of enabledMcps) {
      const def = item.validated.definition;
      if (!mcpTransports.has(def.transport)) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support '${def.transport}' MCP transport.`,
          'mcp_transport_unsupported'
        );
      }
      if (mcpHasCredentials(def) && refused.mcpServerCredentials !== undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' refuses MCP server credentials (${refused.mcpServerCredentials}).`,
          'mcp_credentials_unsupported'
        );
      }
    }

    if (preparedSkills.length > 0) {
      const skillsSupported =
        refused.appendSystemPrompt === undefined &&
        mcpTransports.has('http') &&
        refused.mcpServerCredentials === undefined;
      if (!skillsSupported) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not support on-demand role skill delivery.`,
          'skills_unsupported'
        );
      }
    }

    // Resolve model secret (in-memory only) after verifying target env var exists.
    let modelSecretEntry: readonly [string, string] | undefined;
    let modelCredentialFact: { readonly credentialId: string; readonly version: number } | undefined;
    if (authSource === 'workbench_credential') {
      if (refused.env !== undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' refuses session environment overrides (${refused.env}).`,
          'credential_env_unsupported'
        );
      }
      const credentials = await this.#oarAdapter.credentialsOf(kind);
      const envName = selectCredentialEnvName(credentials, catalog, model.providerId);
      if (envName === undefined) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          `Runtime '${kind}' does not declare a secret environment variable for provider '${model.providerId}'.`,
          'credential_env_unsupported'
        );
      }
      let secret;
      try {
        secret = await this.#secretReader.read(
          {
            actor: 'local-owner',
            purpose: 'model-provider',
            scopeId: request.scopeId,
            roleRevision: request.settings.roleRevision
          },
          credentialIds[0]!
        );
      } catch {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The selected model credential could not be read.',
          'model_credential_unavailable'
        );
      }
      this.#assertOpen();
      modelSecretEntry = [envName, secret.value];
      modelCredentialFact = { credentialId: secret.credentialId, version: secret.version };
    }

    // Resolve MCP secrets (in-memory only) for enabled MCP entries.
    const mcpServers: McpServer[] = [];
    const mcpCredentialFacts: Array<{
      readonly resourceId: string;
      readonly revision: number;
      readonly credentialId: string;
      readonly version: number;
      readonly field: string;
    }> = [];

    for (const item of enabledMcps) {
      const def = item.validated.definition;
      const resourceRef = { resourceId: item.pin.resourceId!, revision: item.pin.revision! };
      if (def.transport === 'stdio') {
        const envEntries: Record<string, string> = {};
        for (const [key, val] of Object.entries(def.environment ?? {})) {
          if (val.kind === 'literal') {
            envEntries[key] = val.value;
          } else {
            let secret;
            try {
              secret = await this.#secretReader.read(
                {
                  actor: 'local-owner',
                  purpose: 'mcp',
                  scopeId: request.scopeId,
                  roleRevision: request.settings.roleRevision,
                  resourceRef
                },
                val.credentialId
              );
            } catch {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                'A selected MCP credential could not be read.',
                'resource_secret_unavailable'
              );
            }
            this.#assertOpen();
            envEntries[key] = secret.value;
            mcpCredentialFacts.push({
              resourceId: resourceRef.resourceId,
              revision: resourceRef.revision,
              credentialId: secret.credentialId,
              version: secret.version,
              field: `env.${key}`
            });
          }
        }
        const [command, ...args] = def.command;
        mcpServers.push({
          name: item.pin.name.trim(),
          command: command!,
          ...(args.length === 0 ? {} : { args }),
          ...(Object.keys(envEntries).length === 0 ? {} : { env: envEntries })
        });
      } else {
        const headers: Record<string, string> = {};
        for (const [key, val] of Object.entries(def.headers ?? {})) {
          if (val.kind === 'literal') {
            headers[key] = val.value;
          } else {
            let secret;
            try {
              secret = await this.#secretReader.read(
                {
                  actor: 'local-owner',
                  purpose: 'mcp',
                  scopeId: request.scopeId,
                  roleRevision: request.settings.roleRevision,
                  resourceRef
                },
                val.credentialId
              );
            } catch {
              throw new RuntimeModuleError(
                'runtime_unavailable',
                'A selected MCP credential could not be read.',
                'resource_secret_unavailable'
              );
            }
            this.#assertOpen();
            headers[key] = secret.value;
            mcpCredentialFacts.push({
              resourceId: resourceRef.resourceId,
              revision: resourceRef.revision,
              credentialId: secret.credentialId,
              version: secret.version,
              field: `header.${key}`
            });
          }
        }
        mcpServers.push({
          name: item.pin.name.trim(),
          type: 'http',
          url: def.url,
          ...(Object.keys(headers).length === 0 ? {} : { headers })
        });
      }
    }

    this.#assertOpen();
    const currentInstallation = this.#store.getInstallation(request.runtimeId);
    if (!currentInstallation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(currentInstallation);
    if (
      currentInstallation.version !== installation.version ||
      currentInstallation.executablePath !== installation.executablePath
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The selected installation changed during preparation.',
        'runtime_installation_changed'
      );
    }

    const effectiveVariant = request.settings.thinking?.variant ?? model.variant;
    const selectedModel: ModelSelection = {
      providerId: model.providerId,
      modelId: model.modelId,
      ...(effectiveVariant === undefined ? {} : { variant: effectiveVariant })
    };
    const agentId = agentIdFor(request.scopeId);
    const hasStdioMcp = mcpServers.some((server) => !('type' in server));
    const sessionEnv = buildControlledSessionEnv(
      kind,
      resolvedEnv.env,
      hasStdioMcp,
      modelSecretEntry
    );
    const appendSystemPrompt = buildRoleSkillSystemPrompt(
      request.settings.instructions,
      preparedSkills
    );

    const preparationId = this.#idFactory();
    const createdAt = this.#now();
    const snapshotHash = stableHash({
      runtimeId: request.runtimeId,
      kind,
      runtimeVersion: installation.version,
      scopeId: request.scopeId,
      workspaceDirectory,
      authSource,
      model: selectedModel,
      instructions: request.settings.instructions,
      skills: preparedSkills.map((item) => ({
        resourceId: item.resourceId,
        revision: item.revision,
        name: item.name,
        sourceDigest: item.sourceDigest
      })),
      mcp: validatedMcps.map((item) => ({
        resourceId: item.pin.resourceId,
        revision: item.pin.revision,
        name: item.pin.name,
        digest: item.validated.digest,
        enabled: item.validated.definition.enabled
      })),
      ...(modelCredentialFact === undefined ? {} : { modelCredential: modelCredentialFact }),
      mcpCredentials: mcpCredentialFacts,
      deliveryVersion: OAR_DELIVERY_VERSION
    });

    const resourceSnapshot: RuntimePreparationResourceSnapshot | undefined = hasResources
      ? {
          schema: 'workbench.runtime-preparation-resources-v1',
          deliveryVersion: OAR_DELIVERY_VERSION,
          workspaceDirectory,
          authSource,
          ...(modelCredentialFact === undefined ? {} : { modelCredential: modelCredentialFact }),
          mcpCredentials: mcpCredentialFacts,
          resources: [
            ...preparedSkills.map((item) => ({
              resourceId: item.resourceId,
              revision: item.revision,
              kind: 'skill' as const,
              name: item.name,
              nativeName: item.name,
              sourceDigest: item.sourceDigest,
              deliveryDigest: item.sourceDigest
            })),
            ...validatedMcps.map((item) => ({
              resourceId: item.pin.resourceId!,
              revision: item.pin.revision!,
              kind: 'mcp' as const,
              name: item.pin.name,
              nativeName: item.pin.name.trim(),
              sourceDigest: item.validated.digest,
              deliveryDigest: item.validated.digest,
              transport: item.validated.definition.transport,
              enabled: item.validated.definition.enabled
            }))
          ]
        }
      : undefined;

    const preparationRow: RuntimePreparationRow = {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      processId: `oar:${preparationId}`,
      agentId,
      model: selectedModel,
      workspaceDirectory,
      configPath: '',
      createdAt,
      ...(resourceSnapshot === undefined ? {} : { resourceSnapshot })
    };
    this.#store.addPreparation(preparationRow);

    this.#preparations.set(preparationId, {
      preparationId,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      kind,
      executablePath: installation.executablePath,
      version: installation.version,
      workspaceDirectory,
      authSource,
      model: selectedModel,
      oarModel: formatOarModelSelection(kind, selectedModel),
      ...(effectiveVariant === undefined ? {} : { oarEffort: effectiveVariant }),
      agentId,
      snapshotHash,
      ...(appendSystemPrompt === undefined ? {} : { appendSystemPrompt }),
      env: sessionEnv,
      mcpServers,
      skills: preparedSkills,
      refusedSessionOptions: refused
    });

    const publicResources: readonly RuntimePreparationResource[] | undefined =
      resourceSnapshot === undefined
        ? undefined
        : resourceSnapshot.resources.map((item) => ({
            resourceId: item.resourceId,
            revision: item.revision,
            kind: item.kind,
            name: item.name,
            nativeName: item.nativeName,
            sourceDigest: item.sourceDigest,
            ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
            ...(item.transport === undefined ? {} : { transport: item.transport }),
            ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
            status: item.kind === 'mcp' && item.enabled === false ? 'disabled' : 'available',
            observed: item.kind === 'mcp' ? item.enabled !== false : true,
            verified: true,
            observedAt: createdAt
          }));

    return {
      preparationId,
      authSource,
      runtimeId: request.runtimeId,
      scopeId: request.scopeId,
      snapshotHash,
      model: selectedModel,
      agentId,
      workspaceDirectory,
      status: 'ready',
      ...(publicResources === undefined ? {} : { resources: publicResources })
    };
  }

  #contextForPreparation(preparation: RuntimePreparationRow): PreparedOarContext {
    const cached = this.#preparations.get(preparation.preparationId);
    if (cached !== undefined) return cached;
    const installation = this.#store.getInstallation(preparation.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(installation);
    const kind = installation.kind as OarRuntimeKind;
    if (
      preparation.authSource !== 'native_current' ||
      (preparation.resourceSnapshot?.resources.length ?? 0) > 0
    ) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'In-memory preparation credentials or resources are no longer available; re-prepare before opening.',
        'preparation_context_unavailable'
      );
    }
    const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
    return {
      preparationId: preparation.preparationId,
      runtimeId: preparation.runtimeId,
      scopeId: preparation.scopeId,
      kind,
      executablePath: installation.executablePath,
      version: installation.version,
      workspaceDirectory: preparation.workspaceDirectory,
      authSource: 'native_current',
      model: preparation.model,
      oarModel: formatOarModelSelection(kind, preparation.model),
      ...(preparation.model.variant === undefined ? {} : { oarEffort: preparation.model.variant }),
      agentId: preparation.agentId,
      snapshotHash: preparation.snapshotHash,
      env: buildControlledSessionEnv(kind, resolvedEnv.env, false),
      mcpServers: [],
      skills: [],
      refusedSessionOptions: {}
    };
  }

  async #openManagedSession(
    ctx: PreparedOarContext,
    options: {
      readonly resume?: string;
      readonly cwdOverride?: string;
      readonly title?: string;
    }
  ): Promise<OarLiveSessionHandle> {
    if (this.#oarAdapter.openSession === undefined) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The configured OAR adapter does not support opening sessions.',
        'oar_session_unsupported'
      );
    }
    const installation = this.#store.getInstallation(ctx.runtimeId);
    if (!installation) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The runtime installation is not registered.',
        'runtime_not_registered'
      );
    }
    assertExecutionSupported(installation);

    let skillServer: ServedMcpTools | undefined;
    try {
      if (ctx.skills.length > 0) {
        skillServer = await startRoleSkillMcpServer(ctx.skills);
      }
      const allMcpServers: McpServer[] = [
        ...ctx.mcpServers,
        ...(skillServer === undefined ? [] : [skillServer.server])
      ];
      const includeEnv =
        ctx.refusedSessionOptions.env === undefined && Object.keys(ctx.env).length > 0;
      const includeName =
        options.title !== undefined &&
        options.title.trim() !== '' &&
        ctx.refusedSessionOptions.name === undefined;

      const sessionOptions: SessionOptions = {
        cwd: options.cwdOverride ?? ctx.workspaceDirectory,
        model: ctx.oarModel,
        ...(ctx.oarEffort === undefined ? {} : { effort: ctx.oarEffort }),
        ...(options.resume === undefined ? {} : { resume: options.resume }),
        ...(includeName ? { name: options.title!.trim() } : {}),
        ...(ctx.appendSystemPrompt === undefined
          ? {}
          : { appendSystemPrompt: ctx.appendSystemPrompt }),
        ...(includeEnv ? { env: ctx.env } : {}),
        ...(allMcpServers.length === 0 ? {} : { mcpServers: allMcpServers })
      };

      const session = await this.#oarAdapter.openSession(
        ctx.kind,
        toAvailableInstallation(installation),
        sessionOptions
      );

      let disposePromise: Promise<void> | undefined;
      const handle: OarLiveSessionHandle = {
        nativeSessionId: session.id,
        runtimeId: ctx.runtimeId,
        scopeId: ctx.scopeId,
        preparationId: ctx.preparationId,
        kind: ctx.kind,
        directory: options.cwdOverride ?? ctx.workspaceDirectory,
        session,
        ...(skillServer === undefined ? {} : { skillServer }),
        exited: false,
        disposed: false,
        dispose: () => {
          disposePromise ??= (async () => {
            handle.disposed = true;
            if (this.#liveSessions.get(handle.nativeSessionId) === handle) {
              this.#liveSessions.delete(handle.nativeSessionId);
            }
            const results = await Promise.allSettled([
              session.dispose(),
              skillServer === undefined ? Promise.resolve() : skillServer.close()
            ]);
            const rejected = results.find((item) => item.status === 'rejected');
            if (rejected !== undefined && rejected.status === 'rejected') {
              throw rejected.reason;
            }
          })();
          return disposePromise;
        }
      };

      session.events((event) => {
        if (event.kind === 'exited') {
          handle.exited = true;
        }
      });

      this.#liveSessions.set(handle.nativeSessionId, handle);
      return handle;
    } catch (error) {
      if (skillServer !== undefined) {
        await skillServer.close().catch(() => undefined);
      }
      const classified = classifyOarError(error);
      throw new RuntimeModuleError(
        classified.code,
        classified.message,
        classified.reasonCode,
        options.resume === undefined
          ? undefined
          : { runtimeId: ctx.runtimeId, sessionId: options.resume }
      );
    }
  }

  async createSession(input: {
    readonly preparationId: string;
    readonly title?: string;
  }): Promise<RuntimeNativeSession> {
    return this.#track(async () => {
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
        runtimeId: preparation.runtimeId,
        preparationId: preparation.preparationId,
        workspaceDirectory: preparation.workspaceDirectory
      });
      const ctx = this.#contextForPreparation(preparation);
      const title = input.title?.trim() || `workbench-${preparation.scopeId.slice(0, 8)}`;
      const handle = await this.#openManagedSession(ctx, { title });
      const createdAt = this.#now();
      const row: RuntimeSessionRow = {
        nativeSessionId: handle.nativeSessionId,
        authSource: preparation.authSource,
        runtimeId: preparation.runtimeId,
        scopeId: preparation.scopeId,
        snapshotHash: preparation.snapshotHash,
        preparationId: preparation.preparationId,
        directory: preparation.workspaceDirectory,
        model: preparation.model,
        agentId: preparation.agentId,
        title,
        state: 'ready',
        createdAt,
        updatedAt: createdAt
      };
      try {
        this.#store.addSession(row);
      } catch (error) {
        await handle.dispose().catch(() => undefined);
        throw error;
      }
      return sessionFromRow(row);
    });
  }

  /**
   * Opens or reuses a live OAR session for an already-registered Workbench
   * session row. Enforces installation execution capability checks when
   * opening/resuming a new session handle.
   */
  async openLiveSession(
    nativeSessionId: string,
    preparationId: string
  ): Promise<OarLiveSessionHandle> {
    return this.#track(async () => {
      const row = this.#store.getSession(nativeSessionId);
      if (!row) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The owned native Session was not found.',
          'session_not_found'
        );
      }
      const preparation = this.#store.getPreparation(preparationId);
      if (!preparation) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The preparation was not found.',
          'preparation_not_found'
        );
      }
      if (row.runtimeId !== preparation.runtimeId || row.scopeId !== preparation.scopeId) {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'The preparation does not belong to the owned Session scope.',
          'preparation_scope_mismatch'
        );
      }
      const installation = this.#store.getInstallation(row.runtimeId);
      if (!installation) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The runtime installation is not registered.',
          'runtime_not_registered'
        );
      }
      assertExecutionSupported(installation);

      const existing = this.#liveSessions.get(nativeSessionId);
      if (
        existing !== undefined &&
        !existing.disposed &&
        !existing.exited &&
        existing.preparationId === preparation.preparationId &&
        existing.directory === preparation.workspaceDirectory
      ) {
        return existing;
      }
      if (existing !== undefined) {
        await existing.dispose().catch(() => undefined);
      }

      const ctx = this.#contextForPreparation(preparation);
      const handle = await this.#openManagedSession(ctx, { resume: nativeSessionId });
      if (
        row.preparationId !== preparation.preparationId ||
        row.snapshotHash !== preparation.snapshotHash ||
        row.directory !== preparation.workspaceDirectory
      ) {
        this.#store.updateSessionBinding(nativeSessionId, {
          preparationId: preparation.preparationId,
          snapshotHash: preparation.snapshotHash,
          directory: preparation.workspaceDirectory,
          model: preparation.model,
          agentId: preparation.agentId,
          now: this.#now()
        });
      }
      return handle;
    });
  }

  /**
   * Returns an already-live in-process OAR session without checking installation
   * capability degradation and without ever spawning a new session (`R01` /
   * `OAR1-R3-01` / `W13-A` startup reconcile contract).
   */
  getExistingLiveSession(nativeSessionId: string): OarLiveSessionHandle | undefined {
    const existing = this.#liveSessions.get(nativeSessionId);
    if (existing === undefined || existing.disposed) return undefined;
    return existing;
  }

  async getSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.#track(async () => {
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory
      });
      return sessionFromRow(row);
    });
  }

  async reconcileSession(reference: string | NativeSessionRef): Promise<RuntimeNativeSession> {
    return this.getSession(reference);
  }

  async moveSession(
    nativeSessionId: string,
    directory: string,
    attemptId?: string
  ): Promise<RuntimeNativeSession> {
    const submission = await this.moveSessionForAttempt(
      nativeSessionId,
      directory,
      attemptId ?? this.#idFactory()
    );
    if (submission.status === 'confirmed') {
      const row = this.#store.getSession(nativeSessionId);
      if (row) return sessionFromRow(row);
    }
    throw new RuntimeModuleError(
      'runtime_unavailable',
      submission.status === 'confirmed'
        ? 'The moved Session could not be read back.'
        : `Session move could not complete (${submission.reasonCode}).`,
      submission.status === 'confirmed' ? 'session_not_found' : submission.reasonCode
    );
  }

  async moveSessionForAttempt(
    nativeSessionId: string,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    return this.#track(async () => {
      const row = this.#sessionRow(nativeSessionId);
      const targetDirectory = accessibleWorkspace(directory);
      this.#authorizer.authorize('session.move', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        targetDirectory
      });

      const installation = this.#store.getInstallation(row.runtimeId);
      if (!installation) {
        return { status: 'refused', reasonCode: 'runtime_not_registered' };
      }
      if (installation.capabilities.move?.status !== 'supported') {
        return {
          status: 'refused',
          reasonCode: installation.capabilities.move?.reasonCode ?? 'oar_resume_cwd_unsupported'
        };
      }
      try {
        assertExecutionSupported(installation);
      } catch (error) {
        return {
          status: 'refused',
          reasonCode:
            error instanceof RuntimeModuleError
              ? (error.reasonCode ?? 'execution_unsupported')
              : 'execution_unsupported'
        };
      }
      if (targetDirectory === row.directory) {
        return { status: 'refused', reasonCode: 'move_directory_unchanged' };
      }
      if (this.#store.getActiveExecutionBySession(nativeSessionId) !== undefined) {
        return { status: 'refused', reasonCode: 'session_busy' };
      }

      const reservationId = this.#idFactory();
      const now = this.#now();
      const reserved = this.#store.tryReserveMove({
        nativeSessionId,
        runtimeId: row.runtimeId,
        scopeId: row.scopeId,
        reservationId,
        attemptId,
        fromDirectory: row.directory,
        targetDirectory,
        state: 'pending',
        requestedAt: now,
        updatedAt: now
      });
      if (!reserved) {
        return { status: 'refused', reasonCode: 'session_move_in_progress' };
      }

      const existing = this.#liveSessions.get(nativeSessionId);
      if (existing !== undefined) {
        await existing.dispose().catch(() => undefined);
      }

      const preparation = this.#store.getPreparation(row.preparationId);
      const kind = installation.kind as OarRuntimeKind;
      const resolvedEnv = resolveOarRuntimeEnvironment(kind, this.#envOptions);
      const env = buildControlledSessionEnv(kind, resolvedEnv.env, false);

      try {
        if (this.#oarAdapter.openSession === undefined) {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' };
        }
        const caps = await this.#oarAdapter.sessionCapabilities(
          kind,
          toAvailableInstallation(installation)
        );
        const includeEnv = caps.refusedSessionOptions?.env === undefined;
        const reopened = await this.#oarAdapter.openSession(
          kind,
          toAvailableInstallation(installation),
          {
            cwd: targetDirectory,
            resume: nativeSessionId,
            ...(includeEnv ? { env } : {})
          }
        );
        const confirmedId = reopened.id;
        await reopened.dispose().catch(() => undefined);
        if (confirmedId !== nativeSessionId) {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'session_identity_mismatch' };
        }
        const completed = this.#store.completeMove(
          nativeSessionId,
          reservationId,
          row.directory,
          targetDirectory,
          {
            attemptId,
            reservationId,
            fromDirectory: row.directory,
            targetDirectory,
            completedAt: this.#now()
          }
        );
        if (!completed) {
          return { status: 'unresolved', reasonCode: 'session_move_state_changed' };
        }
        if (preparation !== undefined) {
          this.#preparations.delete(preparation.preparationId);
        }
        return {
          status: 'confirmed',
          runtimeId: row.runtimeId,
          sessionId: nativeSessionId,
          directory: targetDirectory
        };
      } catch (error) {
        const classified = classifyOarError(error);
        if (
          classified.kind === 'resume_cwd_unsupported' ||
          classified.kind === 'unsupported_option'
        ) {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'oar_resume_cwd_unsupported' };
        }
        if (classified.kind === 'session_not_found') {
          this.#store.clearPendingMove(nativeSessionId, reservationId);
          return { status: 'refused', reasonCode: 'session_reconcile_not_found' };
        }
        this.#store.updatePendingMoveState(nativeSessionId, reservationId, 'pending');
        return { status: 'unresolved', reasonCode: 'session_move_unresolved' };
      }
    });
  }

  async verifyMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    return this.#track(async () => {
      const row = this.#sessionRow(request.reference);
      this.#authorizer.authorize('session.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        targetDirectory: request.targetDirectory
      });
      if (
        request.fromDirectory === request.targetDirectory ||
        request.attemptId.trim() === ''
      ) {
        return { status: 'rejected', reasonCode: 'session_move_invalid' };
      }
      const receipt = this.#store.getMoveReceipt(row.nativeSessionId);
      if (
        receipt !== undefined &&
        receipt.attemptId === request.attemptId &&
        receipt.fromDirectory === request.fromDirectory &&
        receipt.targetDirectory === request.targetDirectory &&
        row.directory === request.targetDirectory
      ) {
        return {
          status: 'confirmed',
          runtimeId: row.runtimeId,
          sessionId: row.nativeSessionId,
          directory: row.directory
        };
      }
      const pending = this.#store.getPendingMove(row.nativeSessionId);
      if (
        pending !== undefined &&
        pending.attemptId === request.attemptId &&
        pending.fromDirectory === request.fromDirectory &&
        pending.targetDirectory === request.targetDirectory
      ) {
        return { status: 'unresolved', reasonCode: 'session_move_pending' };
      }
      return { status: 'rejected', reasonCode: 'session_move_not_confirmed' };
    });
  }

  async getPermissions(
    reference: string | NativeSessionRef
  ): Promise<RuntimeSessionPermissionPolicy> {
    return this.#track(async () => {
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.permissions.get', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory
      });
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive permission approvals are not supported under non-interactive OAR execution.',
        'oar_noninteractive_permissions'
      );
    });
  }

  async updatePermissions(
    reference: string | NativeSessionRef,
    request: RuntimeSessionPermissionUpdate
  ): Promise<RuntimeSessionPermissionReceipt> {
    return this.#track(async () => {
      assertUuid(request.operationId, 'operationId');
      const row = this.#sessionRow(reference);
      this.#authorizer.authorize('session.permissions.update', {
        actor: 'local-owner',
        scopeId: row.scopeId,
        runtimeId: row.runtimeId,
        nativeSessionId: row.nativeSessionId,
        workspaceDirectory: row.directory,
        operationId: request.operationId,
        expectedRevision: request.expectedRevision,
        permissionRules: request.rules
      });
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Interactive permission approvals are not supported under non-interactive OAR execution.',
        'oar_noninteractive_permissions'
      );
    });
  }

  async getPreparationResources(preparationId: string): Promise<RuntimePreparationResources> {
    return this.#track(async () => {
      assertUuid(preparationId, 'preparationId');
      const preparation = this.#store.getPreparation(preparationId);
      if (!preparation) {
        throw new RuntimeModuleError(
          'runtime_not_found',
          'The preparation was not found.',
          'preparation_not_found'
        );
      }
      const snapshot = preparation.resourceSnapshot;
      this.#authorizer.authorize('preparation.resources.get', {
        actor: 'local-owner',
        scopeId: preparation.scopeId,
        runtimeId: preparation.runtimeId,
        preparationId: preparation.preparationId,
        workspaceDirectory: preparation.workspaceDirectory,
        ...(snapshot === undefined
          ? {}
          : {
              resourceRefs: snapshot.resources.map((item) => ({
                resourceId: item.resourceId,
                revision: item.revision,
                digest: item.sourceDigest,
                kind: item.kind
              }))
            })
      });
      const observedAt = this.#now();
      if (snapshot === undefined) {
        return {
          preparationId: preparation.preparationId,
          runtimeId: preparation.runtimeId,
          scopeId: preparation.scopeId,
          snapshotHash: preparation.snapshotHash,
          status: 'ready',
          verified: true,
          observedAt,
          resources: []
        };
      }
      const resources: RuntimePreparationResource[] = snapshot.resources.map((item) => ({
        resourceId: item.resourceId,
        revision: item.revision,
        kind: item.kind,
        name: item.name,
        nativeName: item.nativeName,
        sourceDigest: item.sourceDigest,
        ...(item.deliveryDigest === undefined ? {} : { deliveryDigest: item.deliveryDigest }),
        ...(item.transport === undefined ? {} : { transport: item.transport }),
        ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
        status: item.kind === 'mcp' && item.enabled === false ? 'disabled' : 'available',
        observed: item.kind === 'mcp' ? item.enabled !== false : true,
        verified: true,
        observedAt
      }));
      return {
        preparationId: preparation.preparationId,
        runtimeId: preparation.runtimeId,
        scopeId: preparation.scopeId,
        snapshotHash: preparation.snapshotHash,
        status: 'ready',
        verified: true,
        observedAt,
        resources
      };
    });
  }

  dispose(): Promise<void> {
    this.#disposePromise ??= this.#dispose();
    return this.#disposePromise;
  }

  async #dispose(): Promise<void> {
    this.#closing = true;
    await Promise.allSettled([...this.#inFlight].map((item) => item.promise));
    const handles = [...this.#liveSessions.values()];
    this.#liveSessions.clear();
    this.#preparations.clear();
    const results = await Promise.allSettled(handles.map((handle) => handle.dispose()));
    const failures = results.filter((item) => item.status === 'rejected');
    if (failures.length > 0) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        `Failed to release ${failures.length} live OAR session(s).`,
        'runtime_release_incomplete'
      );
    }
  }

  #sessionRow(reference: string | NativeSessionRef): RuntimeSessionRow {
    const nativeSessionId = typeof reference === 'string' ? reference : reference.sessionId;
    if (typeof nativeSessionId !== 'string' || nativeSessionId.trim() === '') {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    const row = this.#store.getSession(nativeSessionId);
    if (!row) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        'The owned native Session was not found.',
        'session_not_found'
      );
    }
    if (typeof reference !== 'string' && reference.runtimeId !== row.runtimeId) {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'The native Session reference belongs to a different runtime installation.',
        'session_runtime_mismatch'
      );
    }
    return row;
  }
}

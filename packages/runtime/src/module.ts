import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionRecoveryReceipt,
  type ExecutionRecoveryRequest,
  type ExecutionStartReceipt,
  type ExecutionTurnSnapshot,
  type NativeSessionMoveResult,
  type NativeSessionRef,
  type RegisterInstallationRequest,
  type RuntimeAuthorizer,
  type RuntimeAuthorizedAction,
  type RuntimeAuthorizeContext,
  type RuntimeCompactionReceipt,
  type RuntimeCompactionRequest,
  type RuntimeDescriptor,
  type RuntimeDiscoveryService,
  type RuntimeExecutionRequest,
  type RuntimeInstallation,
  type RuntimeInstallationRegistry,
  type RuntimeInteractiveTerminalService,
  type RuntimeKindUsageSummaryRequest,
  type RuntimeNativeHistoricalUsageOptions,
  type RuntimeNativeSession,
  type RuntimeNativeStatusService,
  type RuntimeModelInspectionService,
  type RuntimeNativeSessionService,
  type RuntimeSessionMoveSubmission,
  type RuntimeSessionMoveVerification,
  type RuntimeSessionMoveVerificationRequest,
  type RuntimePreparation,
  type RuntimePreparationRequest,
  type RuntimePreparationResources,
  type RuntimeResourceReader,
  type RuntimeSecretReader,
  type RuntimeSessionPermissionPolicy,
  type RuntimeSessionPermissionReceipt,
  type RuntimeSyncOptions,
  type RuntimeSyncResult,
  type RuntimeUsageSummary,
  type RuntimeUsageSummaryRequest,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import { RuntimeModuleError, type RuntimeModuleErrorCode } from './errors.js';
import { LocalRuntimeDiscovery } from './discovery.js';
import {
  OpenCodeInstallationRegistry,
  projectInteractiveTerminalCapability
} from './installations.js';
import {
  OarModelInspectionService,
  OarNativeStatusService,
  createDefaultOarRuntimeAdapter,
  type OarRuntimeAdapter
} from './oar/index.js';
import { createOarNativeSessionBundle } from './oar/session-service.js';
import { type ModuleMigration } from './migrations.js';
import {
  InteractiveTerminalStore,
  runtimeMigrations
} from './storage/interactive-terminal-store.js';
import type { HerdrCoreTransport } from './interactive-terminal/herdr-protocol.js';
import {
  IsolatedHerdrCoreTransport,
  resolveHerdrCoreExecutable,
  UnavailableHerdrCoreTransport
} from './interactive-terminal/herdr-transport.js';
import {
  RuntimeInteractiveTerminalServiceImpl,
  UnavailableInteractiveTerminalService
} from './interactive-terminal/service.js';
import { RuntimeExecutionService } from './execution-service.js';
import type { OarExecutionPortProvider } from './execution-port.js';
import { RuntimeStore, type RuntimeDatabase } from './store.js';

export { RuntimeModuleError, type RuntimeModuleErrorCode };

/**
 * A statically registered native runtime. Execution methods are added by the
 * concrete adapter in W04; W01 only needs honest capability discovery.
 */
export interface RuntimeAdapter {
  readonly descriptor: RuntimeDescriptor;
}

export interface RuntimeRegistry {
  list(): readonly RuntimeDescriptor[];
  describe(runtimeId: Uuid): RuntimeDescriptor;
}

/**
 * The single execution entry shared by chat and any headless host. A host must
 * be able to start/observe/stop/reconcile without creating a chat.
 */
export interface RuntimeExecutionGateway {
  start(request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt>;
  /** Read the persisted original receipt, never dispatch a turn. */
  getOperation(operationId: Uuid): Promise<ExecutionStartReceipt>;
  observe(executionId: Uuid): Promise<ExecutionSnapshot>;
  events(executionId: Uuid, afterSequence: number, limit?: number): Promise<ExecutionEventPage>;
  /** Read-only native turn snapshot; old injected gateways may omit it. */
  executionTurnSnapshot?(executionId: Uuid): Promise<ExecutionTurnSnapshot>;
  /** Compact a session's native context window; old injected gateways may omit it. */
  compactSession?(request: RuntimeCompactionRequest): Promise<RuntimeCompactionReceipt>;
  /**
   * Strict original-context reconcile for a local host. It may use only an
   * existing owned Native process and must never spawn, log in, prompt, stop or
   * create/adopt a Session. Explicit reconcile/HTTP behavior is unchanged.
   */
  reconcileExisting?(executionId: Uuid): Promise<ExecutionSnapshot>;
  interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt>;
  replyApproval(executionId: Uuid, reply: ApprovalReply): Promise<void>;
  reconcile(executionId: Uuid): Promise<ExecutionSnapshot>;
  recoverExecution(
    executionId: Uuid,
    request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt>;
  moveSession(reference: NativeSessionRef, directory: string): Promise<NativeSessionMoveResult>;
  /** Attributed move used by Chat; Runtime classifies refused vs unresolved. */
  moveSessionForAttempt(
    reference: NativeSessionRef,
    directory: string,
    attemptId: string
  ): Promise<RuntimeSessionMoveSubmission>;
  /**
   * Verify only the original owned move attempt against its recorded
   * from/target and reservation. Returns narrow move facts, never a general
   * Session DTO, and performs no mutation.
   */
  verifySessionMove(
    request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification>;
  /** Read-only per-runtime execution and token usage summary owned by Runtime. */
  summarizeUsage(request: RuntimeUsageSummaryRequest): Promise<RuntimeUsageSummary>;
  /** Read-only brand-level execution and token usage summary across all installations of a kind. */
  summarizeKindUsage(request: RuntimeKindUsageSummaryRequest): Promise<RuntimeUsageSummary>;
}

export interface RuntimeModule {
  readonly registry: RuntimeRegistry;
  readonly installations: RuntimeInstallationRegistry;
  readonly discovery: RuntimeDiscoveryService;
  readonly executions: RuntimeExecutionGateway;
  readonly nativeSessions: RuntimeNativeSessionService;
  readonly nativeStatus: RuntimeNativeStatusService;
  readonly models: RuntimeModelInspectionService;
  readonly interactiveTerminals: RuntimeInteractiveTerminalService;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: {
    readonly registry: 'available';
    readonly installations: 'available' | 'not_implemented';
    readonly discovery: 'available';
    readonly execution: 'available' | 'not_implemented';
    readonly nativeSessions: 'available' | 'not_implemented';
    readonly nativeStatus: 'available' | 'not_implemented';
    readonly models: 'available' | 'not_implemented';
    readonly interactiveTerminals: 'available' | 'not_implemented';
  };
  /**
   * Release this module's owned native resources. Concurrent and repeated calls
   * share one result. An unavailable Native module closes as a no-op.
   */
  close(): Promise<void>;
}

export interface RuntimeModuleOptions {
  readonly adapters?: readonly RuntimeAdapter[];
  readonly executionGateway?: RuntimeExecutionGateway;
  readonly discovery?: RuntimeDiscoveryService;
  readonly database?: RuntimeDatabase;
  readonly dataRoot?: string;
  readonly nativeDataDirectory?: string;
  readonly nativeProviderDefinitions?: Readonly<Record<string, unknown>>;
  readonly codexHomeDirectory?: string;
  readonly codexEnvironment?: Readonly<Record<string, string>>;
  readonly claudeConfigDirectory?: string;
  readonly claudeEnvironment?: Readonly<Record<string, string>>;
  readonly piAgentDirectory?: string;
  readonly piEnvironment?: Readonly<Record<string, string>>;
  readonly runtimeEnvironmentOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly nativeHistoricalUsage?: RuntimeNativeHistoricalUsageOptions;
  readonly oarAdapter?: OarRuntimeAdapter;
  readonly probeFifoAvailable?: () => Promise<boolean>;
  readonly herdrCoreExecutablePath?: string | null;
  readonly interactiveTerminalTransport?: HerdrCoreTransport;
  readonly interactiveTerminalLeaseGraceMs?: number;
  readonly secretReader?: RuntimeSecretReader;
  readonly resourceReader?: RuntimeResourceReader;
  readonly authorizer?: RuntimeAuthorizer;
  readonly probeVersion?: (executablePath: string, kind?: string) => Promise<string>;
  readonly clock?: () => string;
  readonly idFactory?: () => string;
  readonly startupTimeoutMs?: number;
  readonly terminationGraceMs?: number;
  readonly terminationTimeoutMs?: number;
  readonly metadataTimeoutMs?: number;
  readonly maxActiveExecutions?: number;
  readonly recoveryTimeoutMs?: number;
}

export type CreateRuntimeModuleOptions = RuntimeModuleOptions;

class DescriptorRegistry implements RuntimeRegistry {
  readonly #byId = new Map<Uuid, RuntimeDescriptor>();
  readonly #extra: () => readonly RuntimeDescriptor[];

  constructor(adapters: readonly RuntimeAdapter[], extra: () => readonly RuntimeDescriptor[] = () => []) {
    this.#extra = extra;
    for (const adapter of adapters) {
      const { runtimeId } = adapter.descriptor;
      if (this.#byId.has(runtimeId)) {
        throw new RuntimeModuleError(
          'invalid_adapter',
          `Duplicate runtime id '${runtimeId}' was registered.`
        );
      }
      this.#byId.set(runtimeId, Object.freeze({ ...adapter.descriptor }));
    }
  }

  list(): readonly RuntimeDescriptor[] {
    return [...this.#byId.values(), ...this.#extra()];
  }

  describe(runtimeId: Uuid): RuntimeDescriptor {
    const descriptor = this.#byId.get(runtimeId) ?? this.#extra().find((item) => item.runtimeId === runtimeId);
    if (!descriptor) {
      throw new RuntimeModuleError(
        'runtime_not_found',
        `Runtime '${runtimeId}' is not registered in this process.`,
        'runtime_not_registered'
      );
    }
    return descriptor;
  }
}

class UnavailableExecutionGateway implements RuntimeExecutionGateway {
  async start(_request: RuntimeExecutionRequest): Promise<ExecutionStartReceipt> {
    throw this.#unavailable();
  }

  async getOperation(_operationId: Uuid): Promise<ExecutionStartReceipt> {
    throw this.#unavailable();
  }

  async observe(_executionId: Uuid): Promise<ExecutionSnapshot> {
    throw this.#unavailable();
  }

  async events(
    _executionId: Uuid,
    _afterSequence: number,
    _limit?: number
  ): Promise<ExecutionEventPage> {
    throw this.#unavailable();
  }

  async interrupt(_executionId: Uuid, _operationId: Uuid): Promise<StopReceipt> {
    throw this.#unavailable();
  }

  async replyApproval(_executionId: Uuid, _reply: ApprovalReply): Promise<void> {
    throw this.#unavailable();
  }

  async reconcile(_executionId: Uuid): Promise<ExecutionSnapshot> {
    throw this.#unavailable();
  }

  async recoverExecution(
    _executionId: Uuid,
    _request: ExecutionRecoveryRequest
  ): Promise<ExecutionRecoveryReceipt> {
    throw this.#unavailable();
  }

  async moveSession(
    _reference: NativeSessionRef,
    _directory: string
  ): Promise<NativeSessionMoveResult> {
    throw this.#unavailable();
  }

  async moveSessionForAttempt(
    _reference: NativeSessionRef,
    _directory: string,
    _attemptId: string
  ): Promise<RuntimeSessionMoveSubmission> {
    throw this.#unavailable();
  }

  async verifySessionMove(
    _request: RuntimeSessionMoveVerificationRequest
  ): Promise<RuntimeSessionMoveVerification> {
    throw this.#unavailable();
  }

  async summarizeUsage(_request: RuntimeUsageSummaryRequest): Promise<RuntimeUsageSummary> {
    throw this.#unavailable();
  }

  async summarizeKindUsage(_request: RuntimeKindUsageSummaryRequest): Promise<RuntimeUsageSummary> {
    throw this.#unavailable();
  }

  async compactSession(_request: RuntimeCompactionRequest): Promise<RuntimeCompactionReceipt> {
    throw this.#unavailable();
  }

  #unavailable(): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      'Native runtime execution is not available in this build.',
      'not_implemented'
    );
  }
}

class UnavailableInstallationRegistry implements RuntimeInstallationRegistry {
  async list(): Promise<readonly RuntimeInstallation[]> {
    throw this.#unavailable();
  }

  async register(_request: RegisterInstallationRequest): Promise<RuntimeInstallation> {
    throw this.#unavailable();
  }

  async describe(_runtimeId: Uuid): Promise<RuntimeInstallation> {
    throw this.#unavailable();
  }

  async syncDiscovered(_options?: RuntimeSyncOptions): Promise<RuntimeSyncResult> {
    throw this.#unavailable();
  }

  async getPreferences(): Promise<Readonly<Record<string, Uuid>>> {
    throw this.#unavailable();
  }

  async setPreferred(_kind: string, _runtimeId: Uuid): Promise<void> {
    throw this.#unavailable();
  }

  #unavailable(): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      'Runtime installation storage is not configured.',
      'not_implemented'
    );
  }
}

class UnavailableNativeSessionService implements RuntimeNativeSessionService {
  async prepare(_request: RuntimePreparationRequest): Promise<RuntimePreparation> {
    throw this.#unavailable();
  }

  async createSession(): Promise<RuntimeNativeSession> {
    throw this.#unavailable();
  }

  async getSession(): Promise<RuntimeNativeSession> {
    throw this.#unavailable();
  }

  async reconcileSession(): Promise<RuntimeNativeSession> {
    throw this.#unavailable();
  }

  async moveSession(): Promise<RuntimeNativeSession> {
    throw this.#unavailable();
  }

  async verifyMove(): Promise<RuntimeSessionMoveVerification> {
    throw this.#unavailable();
  }

  async getPermissions(): Promise<RuntimeSessionPermissionPolicy> {
    throw this.#unavailable();
  }

  async updatePermissions(): Promise<RuntimeSessionPermissionReceipt> {
    throw this.#unavailable();
  }

  async getPreparationResources(): Promise<RuntimePreparationResources> {
    throw this.#unavailable();
  }

  async dispose(): Promise<void> {
    // A module without configured Native resources owns nothing to release.
  }

  #unavailable(): RuntimeModuleError {
    return new RuntimeModuleError(
      'runtime_unavailable',
      'Native Session preparation is not configured.',
      'not_implemented'
    );
  }
}

export function createRuntimeModule(options: RuntimeModuleOptions = {}): RuntimeModule {
  const store = options.database ? new RuntimeStore(options.database) : undefined;
  const interactiveTerminalStore = options.database
    ? new InteractiveTerminalStore(options.database)
    : undefined;
  const resolvedHerdrCorePath =
    options.interactiveTerminalTransport !== undefined
      ? null
      : resolveHerdrCoreExecutable(options.herdrCoreExecutablePath);
  const interactiveTerminalBackendAvailable =
    Boolean(store && interactiveTerminalStore && options.dataRoot && options.authorizer) &&
    (options.interactiveTerminalTransport !== undefined || resolvedHerdrCorePath !== null);

  const oarAdapter = options.oarAdapter ?? createDefaultOarRuntimeAdapter();

  const registry = new DescriptorRegistry(options.adapters ?? [], () =>
    (store?.listInstallations() ?? []).map((raw) => {
      const installation = projectInteractiveTerminalCapability(
        raw,
        interactiveTerminalBackendAvailable
      );
      return {
        runtimeId: installation.runtimeId,
        kind: installation.kind,
        displayName: installation.brand?.name ?? installation.kind,
        executablePath: installation.executablePath,
        version: installation.version,
        ...(installation.brand === undefined ? {} : { brand: installation.brand }),
        ...(installation.suggestedMinVersion === undefined
          ? {}
          : { suggestedMinVersion: installation.suggestedMinVersion }),
        capabilities: installation.capabilities
      };
    })
  );
  const discovery =
    options.discovery ??
    new LocalRuntimeDiscovery({
      registeredInstallations: () => store?.listInstallations() ?? [],
      ...(options.clock === undefined ? {} : { now: options.clock })
    });
  const installationsRegistry = store
    ? new OpenCodeInstallationRegistry({
        store,
        discovery,
        ...(options.authorizer === undefined ? {} : { authorizer: options.authorizer }),
        oarAdapter,
        interactiveTerminalAvailable: () => interactiveTerminalBackendAvailable,
        ...(options.probeVersion === undefined ? {} : { probeVersion: options.probeVersion }),
        ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
        ...(options.clock === undefined ? {} : { now: options.clock })
      })
    : undefined;
  const installations: RuntimeInstallationRegistry =
    installationsRegistry ?? new UnavailableInstallationRegistry();

  let nativeSessions: RuntimeNativeSessionService = new UnavailableNativeSessionService();
  let portProvider: OarExecutionPortProvider | undefined;
  if (store && options.dataRoot && options.secretReader && options.authorizer) {
    const bundle = createOarNativeSessionBundle({
      store,
      dataRoot: options.dataRoot,
      oarAdapter,
      ...(options.probeFifoAvailable === undefined
        ? {}
        : { probeFifoAvailable: options.probeFifoAvailable }),
      ...(options.terminationTimeoutMs === undefined
        ? {}
        : { terminationTimeoutMs: options.terminationTimeoutMs }),
      ...(options.nativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: options.nativeDataDirectory }),
      ...(options.codexHomeDirectory === undefined
        ? {}
        : { codexHomeDirectory: options.codexHomeDirectory }),
      ...(options.codexEnvironment === undefined
        ? {}
        : { codexEnvironment: options.codexEnvironment }),
      ...(options.claudeConfigDirectory === undefined
        ? {}
        : { claudeConfigDirectory: options.claudeConfigDirectory }),
      ...(options.claudeEnvironment === undefined
        ? {}
        : { claudeEnvironment: options.claudeEnvironment }),
      ...(options.piAgentDirectory === undefined
        ? {}
        : { piAgentDirectory: options.piAgentDirectory }),
      ...(options.piEnvironment === undefined
        ? {}
        : { piEnvironment: options.piEnvironment }),
      ...(options.runtimeEnvironmentOverrides === undefined
        ? {}
        : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
      secretReader: options.secretReader,
      ...(options.resourceReader === undefined
        ? {}
        : { resourceReader: options.resourceReader }),
      authorizer: options.authorizer,
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory })
    });
    nativeSessions = bundle.nativeSessions;
    portProvider = bundle.ports;
  }

  const modelInspectionService =
    store && options.authorizer
      ? new OarModelInspectionService({
          store,
          authorizer: options.authorizer,
          oarAdapter,
          ...(options.secretReader === undefined ? {} : { secretReader: options.secretReader }),
          ...(options.nativeDataDirectory === undefined
            ? {}
            : { nativeDataDirectory: options.nativeDataDirectory }),
          ...(options.codexHomeDirectory === undefined
            ? {}
            : { codexHomeDirectory: options.codexHomeDirectory }),
          ...(options.codexEnvironment === undefined
            ? {}
            : { codexEnvironment: options.codexEnvironment }),
          ...(options.claudeConfigDirectory === undefined
            ? {}
            : { claudeConfigDirectory: options.claudeConfigDirectory }),
          ...(options.claudeEnvironment === undefined
            ? {}
            : { claudeEnvironment: options.claudeEnvironment }),
          ...(options.piAgentDirectory === undefined
            ? {}
            : { piAgentDirectory: options.piAgentDirectory }),
          ...(options.piEnvironment === undefined
            ? {}
            : { piEnvironment: options.piEnvironment }),
          ...(options.runtimeEnvironmentOverrides === undefined
            ? {}
            : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
          ...(options.metadataTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.metadataTimeoutMs }),
          ...(options.clock === undefined ? {} : { now: options.clock })
        })
      : undefined;

  const models: RuntimeModelInspectionService =
    modelInspectionService ?? {
      async inspect() {
        throw new RuntimeModuleError(
          'runtime_unavailable',
          'Native model metadata inspection is not configured.',
          'not_implemented'
        );
      }
    };

  const nativeStatus: RuntimeNativeStatusService =
    store && options.dataRoot && options.authorizer
      ? new OarNativeStatusService({
          store,
          dataRoot: options.dataRoot,
          authorizer: options.authorizer,
          oarAdapter,
          ...(options.nativeDataDirectory === undefined
            ? {}
            : { nativeDataDirectory: options.nativeDataDirectory }),
          ...(options.codexHomeDirectory === undefined
            ? {}
            : { codexHomeDirectory: options.codexHomeDirectory }),
          ...(options.codexEnvironment === undefined
            ? {}
            : { codexEnvironment: options.codexEnvironment }),
          ...(options.claudeConfigDirectory === undefined
            ? {}
            : { claudeConfigDirectory: options.claudeConfigDirectory }),
          ...(options.claudeEnvironment === undefined
            ? {}
            : { claudeEnvironment: options.claudeEnvironment }),
          ...(options.piAgentDirectory === undefined
            ? {}
            : { piAgentDirectory: options.piAgentDirectory }),
          ...(options.piEnvironment === undefined
            ? {}
            : { piEnvironment: options.piEnvironment }),
          ...(options.runtimeEnvironmentOverrides === undefined
            ? {}
            : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
          ...(options.metadataTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.metadataTimeoutMs }),
          ...(options.clock === undefined ? {} : { now: options.clock })
        })
      : {
          async inspect() {
            throw new RuntimeModuleError(
              'runtime_unavailable',
              'Native account metadata is not configured.',
              'not_implemented'
            );
          }
        };

  let executions: RuntimeExecutionGateway = new UnavailableExecutionGateway();
  let executionService: RuntimeExecutionService | undefined;
  if (!options.executionGateway && store && portProvider && options.dataRoot) {
    executionService = new RuntimeExecutionService({
      store,
      nativeSessions,
      ports: portProvider,
      dataRoot: options.dataRoot,
      authorizer: options.authorizer!,
      ...(options.nativeHistoricalUsage === undefined
        ? {}
        : { nativeHistoricalUsage: options.nativeHistoricalUsage }),
      ...(options.nativeDataDirectory === undefined
        ? {}
        : { nativeDataDirectory: options.nativeDataDirectory }),
      ...(options.codexHomeDirectory === undefined
        ? {}
        : { codexHomeDirectory: options.codexHomeDirectory }),
      ...(options.codexEnvironment === undefined
        ? {}
        : { codexEnvironment: options.codexEnvironment }),
      ...(options.claudeConfigDirectory === undefined
        ? {}
        : { claudeConfigDirectory: options.claudeConfigDirectory }),
      ...(options.claudeEnvironment === undefined
        ? {}
        : { claudeEnvironment: options.claudeEnvironment }),
      ...(options.piAgentDirectory === undefined
        ? {}
        : { piAgentDirectory: options.piAgentDirectory }),
      ...(options.piEnvironment === undefined ? {} : { piEnvironment: options.piEnvironment }),
      ...(options.runtimeEnvironmentOverrides === undefined
        ? {}
        : { runtimeEnvironmentOverrides: options.runtimeEnvironmentOverrides }),
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
      ...(options.maxActiveExecutions === undefined
        ? {}
        : { maxActiveExecutions: options.maxActiveExecutions }),
      ...(options.recoveryTimeoutMs === undefined
        ? {}
        : { recoveryTimeoutMs: options.recoveryTimeoutMs }),
      ...(options.terminationTimeoutMs === undefined
        ? {}
        : { terminationTimeoutMs: options.terminationTimeoutMs })
    });
    executions = executionService;
  }
  if (options.executionGateway) executions = options.executionGateway;

  let interactiveTerminals: RuntimeInteractiveTerminalService =
    new UnavailableInteractiveTerminalService();
  if (store && interactiveTerminalStore && options.dataRoot && options.authorizer) {
    const transport: HerdrCoreTransport = interactiveTerminalBackendAvailable
      ? (options.interactiveTerminalTransport ??
        new IsolatedHerdrCoreTransport({
          executablePath: resolvedHerdrCorePath!,
          dataRoot: options.dataRoot,
          ...(options.startupTimeoutMs === undefined
            ? {}
            : { startupTimeoutMs: options.startupTimeoutMs }),
          ...(options.terminationGraceMs === undefined
            ? {}
            : { shutdownGraceMs: options.terminationGraceMs }),
          ...(options.terminationTimeoutMs === undefined
            ? {}
            : { shutdownTimeoutMs: options.terminationTimeoutMs })
        }))
      : new UnavailableHerdrCoreTransport();
    interactiveTerminals = new RuntimeInteractiveTerminalServiceImpl({
      runtimeStore: store,
      store: interactiveTerminalStore,
      transport,
      backendAvailable: interactiveTerminalBackendAvailable,
      authorizer: options.authorizer,
      ...(options.codexHomeDirectory === undefined
        ? {}
        : { codexHomeDirectory: options.codexHomeDirectory }),
      ...(options.codexEnvironment === undefined
        ? {}
        : { codexEnvironment: options.codexEnvironment }),
      ...(options.interactiveTerminalLeaseGraceMs === undefined
        ? {}
        : { leaseDisconnectGraceMs: options.interactiveTerminalLeaseGraceMs }),
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory })
    });
  }

  let closePromise: Promise<void> | undefined;
  return Object.freeze({
    registry,
    installations,
    discovery,
    executions,
    nativeSessions,
    nativeStatus,
    models,
    interactiveTerminals,
    migrations: runtimeMigrations,
    availability: Object.freeze({
      registry: 'available' as const,
      installations: store ? ('available' as const) : ('not_implemented' as const),
      discovery: 'available' as const,
      execution:
        executions instanceof UnavailableExecutionGateway
          ? ('not_implemented' as const)
          : ('available' as const),
      nativeSessions:
        nativeSessions instanceof UnavailableNativeSessionService
          ? ('not_implemented' as const)
          : ('available' as const),
      nativeStatus:
        store && options.dataRoot && options.authorizer
          ? ('available' as const)
          : ('not_implemented' as const),
      models:
        modelInspectionService !== undefined
          ? ('available' as const)
          : ('not_implemented' as const),
      interactiveTerminals: interactiveTerminalBackendAvailable
        ? ('available' as const)
        : ('not_implemented' as const)
    }),
    close(): Promise<void> {
      closePromise ??= (async () => {
        let failure: unknown;
        try {
          await (installationsRegistry?.dispose() ?? Promise.resolve());
        } catch (error) {
          failure = error;
        }
        try {
          await (executionService?.dispose() ?? Promise.resolve());
        } catch (error) {
          failure ??= error;
        }
        try {
          await interactiveTerminals.dispose();
        } catch (error) {
          failure ??= error;
        }
        try {
          await (modelInspectionService?.dispose() ?? Promise.resolve());
        } catch (error) {
          failure ??= error;
        }
        try {
          await nativeSessions.dispose();
        } catch (error) {
          failure ??= error;
        }
        if (failure !== undefined) throw failure;
      })();
      return closePromise;
    }
  });
}

export class DenyAllRuntimeAuthorizer implements RuntimeAuthorizer {
  authorize(_action: RuntimeAuthorizedAction, _context: RuntimeAuthorizeContext): void {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Native preparation is not authorized for this caller.',
      'runtime_preparation_denied'
    );
  }
}

export class LocalOwnerRuntimeAuthorizer implements RuntimeAuthorizer {
  authorize(_action: RuntimeAuthorizedAction, context: RuntimeAuthorizeContext): void {
    if (context.actor !== 'local-owner') {
      throw new RuntimeModuleError(
        'runtime_unavailable',
        'Native preparation is limited to the local owner.',
        'local_owner_required'
      );
    }
  }
}

export const contractVersion = WORKBENCH_CONTRACT_VERSION;

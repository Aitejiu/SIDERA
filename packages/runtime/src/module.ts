import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RegisterInstallationRequest,
  type RuntimeAuthorizer,
  type RuntimeAuthorizedAction,
  type RuntimeDescriptor,
  type RuntimeExecutionRequest,
  type RuntimeInstallation,
  type RuntimeInstallationRegistry,
  type RuntimeNativeSession,
  type RuntimeNativeSessionService,
  type RuntimePreparation,
  type RuntimePreparationRequest,
  type RuntimeSecretReader,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import { RuntimeModuleError, type RuntimeModuleErrorCode } from './errors.js';
import { OpenCodeInstallationRegistry } from './installations.js';
import { runtimeMigrations, type ModuleMigration } from './migrations.js';
import { RuntimeNativeService } from './native-service.js';
import { OpenCodeProcessManager, type RuntimeProcessSpawner } from './process.js';
import { RuntimeStore, type RuntimeDatabase } from './store.js';
import type { FetchLike } from './adapters/opencode/client.js';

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
  observe(executionId: Uuid): Promise<ExecutionSnapshot>;
  events(executionId: Uuid, afterSequence: number, limit?: number): Promise<ExecutionEventPage>;
  interrupt(executionId: Uuid, operationId: Uuid): Promise<StopReceipt>;
  replyApproval(executionId: Uuid, reply: ApprovalReply): Promise<void>;
  reconcile(executionId: Uuid): Promise<ExecutionSnapshot>;
  moveSession(reference: NativeSessionRef, directory: string): Promise<NativeSessionRef>;
}

export interface RuntimeModule {
  readonly registry: RuntimeRegistry;
  readonly installations: RuntimeInstallationRegistry;
  readonly executions: RuntimeExecutionGateway;
  readonly nativeSessions: RuntimeNativeSessionService;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: {
    readonly registry: 'available';
    readonly installations: 'available' | 'not_implemented';
    readonly execution: 'available' | 'not_implemented';
    readonly nativeSessions: 'available' | 'not_implemented';
  };
}

export interface RuntimeModuleOptions {
  readonly adapters?: readonly RuntimeAdapter[];
  readonly executionGateway?: RuntimeExecutionGateway;
  readonly database?: RuntimeDatabase;
  readonly dataRoot?: string;
  readonly secretReader?: RuntimeSecretReader;
  readonly authorizer?: RuntimeAuthorizer;
  readonly runtimeId?: Uuid;
  readonly processSpawner?: RuntimeProcessSpawner;
  readonly probeVersion?: (executablePath: string) => Promise<string>;
  readonly clock?: () => string;
  readonly idFactory?: () => string;
  readonly findFreePort?: () => Promise<number>;
  readonly fetchImpl?: FetchLike;
}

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

  async moveSession(
    _reference: NativeSessionRef,
    _directory: string
  ): Promise<NativeSessionRef> {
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

  async moveSession(): Promise<RuntimeNativeSession> {
    throw this.#unavailable();
  }

  async dispose(): Promise<void> {
    throw this.#unavailable();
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
  const registry = new DescriptorRegistry(options.adapters ?? [], () =>
    (store?.listInstallations() ?? []).map((installation) => ({
      runtimeId: installation.runtimeId,
      kind: installation.kind,
      displayName: installation.kind,
      executablePath: installation.executablePath,
      version: installation.version,
      capabilities: installation.capabilities
    }))
  );
  const installations = store
    ? new OpenCodeInstallationRegistry({
        store,
        ...(options.probeVersion === undefined ? {} : { probeVersion: options.probeVersion }),
        ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
        ...(options.clock === undefined ? {} : { now: options.clock })
      })
    : new UnavailableInstallationRegistry();

  let nativeSessions: RuntimeNativeSessionService = new UnavailableNativeSessionService();
  if (
    store &&
    options.dataRoot &&
    options.secretReader &&
    options.authorizer &&
    options.runtimeId
  ) {
    const processManager = new OpenCodeProcessManager({
      store,
      runtimeId: options.runtimeId,
      dataRoot: options.dataRoot,
      ...(options.processSpawner === undefined ? {} : { spawner: options.processSpawner }),
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
      ...(options.findFreePort === undefined ? {} : { findFreePort: options.findFreePort }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl })
    });
    nativeSessions = new RuntimeNativeService({
      store,
      processManager,
      runtimeId: options.runtimeId,
      dataRoot: options.dataRoot,
      secretReader: options.secretReader,
      authorizer: options.authorizer,
      ...(options.clock === undefined ? {} : { now: options.clock }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl })
    });
  }

  return Object.freeze({
    registry,
    installations,
    executions: options.executionGateway ?? new UnavailableExecutionGateway(),
    nativeSessions,
    migrations: runtimeMigrations,
    availability: Object.freeze({
      registry: 'available' as const,
      installations: store ? ('available' as const) : ('not_implemented' as const),
      execution: options.executionGateway ? ('available' as const) : ('not_implemented' as const),
      nativeSessions:
        nativeSessions instanceof UnavailableNativeSessionService
          ? ('not_implemented' as const)
          : ('available' as const)
    })
  });
}

export class DenyAllRuntimeAuthorizer implements RuntimeAuthorizer {
  authorize(_action: RuntimeAuthorizedAction, _context: { actor: 'local-owner'; scopeId: Uuid }): void {
    throw new RuntimeModuleError(
      'runtime_unavailable',
      'Native preparation is not authorized for this caller.',
      'runtime_preparation_denied'
    );
  }
}

export class LocalOwnerRuntimeAuthorizer implements RuntimeAuthorizer {
  authorize(_action: RuntimeAuthorizedAction, context: { actor: 'local-owner'; scopeId: Uuid }): void {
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

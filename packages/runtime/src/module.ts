import {
  WORKBENCH_CONTRACT_VERSION,
  type ApprovalReply,
  type ExecutionEventPage,
  type ExecutionSnapshot,
  type ExecutionStartReceipt,
  type NativeSessionRef,
  type RuntimeDescriptor,
  type RuntimeExecutionRequest,
  type StopReceipt,
  type Uuid
} from './contracts.js';
import type { ModuleMigration } from './migrations.js';

export type RuntimeModuleErrorCode =
  | 'runtime_not_found'
  | 'runtime_unavailable'
  | 'invalid_adapter';

export class RuntimeModuleError extends Error {
  readonly code: RuntimeModuleErrorCode;
  readonly reasonCode?: string;

  constructor(code: RuntimeModuleErrorCode, message: string, reasonCode?: string) {
    super(message);
    this.name = 'RuntimeModuleError';
    this.code = code;
    this.reasonCode = reasonCode;
  }
}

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
  readonly executions: RuntimeExecutionGateway;
  readonly migrations: readonly ModuleMigration[];
  readonly availability: {
    readonly registry: 'available';
    readonly execution: 'available' | 'not_implemented';
  };
}

export interface RuntimeModuleOptions {
  readonly adapters?: readonly RuntimeAdapter[];
  /** Injected by tests or by a composition that provides a real adapter gateway. */
  readonly executionGateway?: RuntimeExecutionGateway;
}

class DescriptorRegistry implements RuntimeRegistry {
  readonly #byId = new Map<Uuid, RuntimeDescriptor>();

  constructor(adapters: readonly RuntimeAdapter[]) {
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
    return [...this.#byId.values()];
  }

  describe(runtimeId: Uuid): RuntimeDescriptor {
    const descriptor = this.#byId.get(runtimeId);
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

/**
 * Create the Runtime module without touching the filesystem, credentials, a
 * native installation or a model. Importing this module has no side effects.
 */
export function createRuntimeModule(options: RuntimeModuleOptions = {}): RuntimeModule {
  const registry = new DescriptorRegistry(options.adapters ?? []);
  return Object.freeze({
    registry,
    executions: options.executionGateway ?? new UnavailableExecutionGateway(),
    migrations: Object.freeze([]) satisfies readonly ModuleMigration[],
    availability: Object.freeze({
      registry: 'available' as const,
      execution: options.executionGateway ? ('available' as const) : ('not_implemented' as const)
    })
  });
}

export const contractVersion = WORKBENCH_CONTRACT_VERSION;

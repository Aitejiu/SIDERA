import type {
  RuntimeModelInspection,
  RuntimeNativeSessionService
} from './contracts.js';
import type { NativeExecutionPortProvider } from './execution-port.js';

/** Internal facade union used by the runtime-kind dispatcher. */
export interface RuntimeNativeFacade
  extends RuntimeNativeSessionService,
    NativeExecutionPortProvider {
  inspectModels(request: {
    readonly runtimeId: string;
    readonly workspaceDirectory: string;
    readonly scopeId: string;
    readonly providerId?: string;
    readonly credentialId?: string;
    readonly modelId?: string;
    readonly variant?: string;
  }): Promise<RuntimeModelInspection>;
  dispose(): Promise<void>;
}

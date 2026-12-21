import type { HarnessDialect, MountModule, RuntimeEngine } from './contracts/index.js';
import { createRuntimeEngine } from './core/engine.js';
import type { RuntimeDriverPort } from './drivers/driver-port.js';
import { createOarDriver } from './drivers/oar/index.js';
import { createBuiltinHarnesses } from './harnesses/index.js';
import { createBuiltinModules } from './modules/index.js';

export * from './contracts/index.js';

export type { RuntimeDriverPort } from './drivers/driver-port.js';
export {
  createScriptedDriver,
  type ScriptedDriver,
  type ScriptedDriverConfig,
  type ScriptedSessionCapabilities,
  type ScriptedSessionScript,
  type ScriptedToolCall,
  type ScriptedTurn
} from './drivers/scripted/index.js';
export { createOarDriver, type OarDriverOptions } from './drivers/oar/index.js';

export {
  createBuiltinModules,
  authMountModule,
  envMountModule,
  skillMountModule,
  mcpMountModule,
  instructionMountModule,
  permissionMountModule
} from './modules/index.js';
export {
  createBuiltinHarnesses,
  claudeHarness,
  codexHarness,
  antigravityHarness,
  opencodeHarness,
  piHarness,
  dshHarness,
  passthroughHarnesses
} from './harnesses/index.js';

export interface CreateRuntimeOptions {
  readonly driver?: RuntimeDriverPort;
  readonly harnesses?: readonly HarnessDialect[];
  readonly modules?: readonly MountModule[];
  readonly hostHome?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

export function createRuntime(options: CreateRuntimeOptions = {}): RuntimeEngine {
  return createRuntimeEngine({
    driver: options.driver ?? createOarDriver(),
    harnesses: options.harnesses ?? createBuiltinHarnesses(),
    modules: options.modules ?? createBuiltinModules(),
    hostHome: options.hostHome,
    hostEnv: options.hostEnv
  });
}

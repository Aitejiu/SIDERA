import type { MountModule } from '../contracts/index.js';
import { authMountModule } from './auth-mount.js';
import { envMountModule } from './env-mount.js';

export { envMountModule } from './env-mount.js';
export { authMountModule } from './auth-mount.js';

export function createBuiltinModules(): readonly MountModule[] {
  return [envMountModule, authMountModule];
}

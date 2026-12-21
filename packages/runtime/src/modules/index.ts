import type { MountModule } from '../contracts/index.js';
import { authMountModule } from './auth-mount.js';
import { envMountModule } from './env-mount.js';
import { instructionMountModule } from './instruction-mount.js';
import { mcpMountModule } from './mcp-mount/index.js';
import { permissionMountModule } from './permission-mount/index.js';
import { skillMountModule } from './skill-mount.js';

export { envMountModule } from './env-mount.js';
export { authMountModule } from './auth-mount.js';
export { skillMountModule } from './skill-mount.js';
export { mcpMountModule } from './mcp-mount/index.js';
export { instructionMountModule } from './instruction-mount.js';
export { permissionMountModule } from './permission-mount/index.js';

export function createBuiltinModules(): readonly MountModule[] {
  return [
    envMountModule,
    authMountModule,
    skillMountModule,
    mcpMountModule,
    instructionMountModule,
    permissionMountModule
  ];
}

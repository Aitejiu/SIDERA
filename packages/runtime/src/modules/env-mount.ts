import path from 'node:path';
import type { MountCanvas, MountContext, MountModule } from '../contracts/index.js';
import { buildSanitizedHostEnvOverlay } from '../core/host-env.js';

export const envMountModule: MountModule = {
  name: 'env-mount',
  order: 10,
  apply(ctx: MountContext, builder: MountCanvas): void {
    // 0. Forward positive entries from configured hostEnv so custom hostEnv injections take effect.
    for (const [key, value] of Object.entries(ctx.hostEnv)) {
      if (value !== undefined) {
        builder.seedHostEnv(key, value);
      }
    }

    // 1. Strip polluted parent terminal env vars and preserve loopback NO_PROXY when proxies are active.
    const hostOverlay = buildSanitizedHostEnvOverlay(ctx.hostEnv);
    for (const [key, value] of Object.entries(hostOverlay)) {
      builder.seedHostEnv(key, value);
    }

    // 2. Guarantee host Node bin directory is prepended to subprocess PATH.
    builder.prependPath(path.dirname(process.execPath));

    // 3. Ensure persistent profile subdirectories exist with 0700 permissions.
    for (const relDir of ctx.harness.persistentDirs ?? []) {
      builder.ensureDir(relDir, 0o700);
    }

    // 4. Apply harness-declared isolated profile environment mappings.
    for (const [key, value] of Object.entries(ctx.harness.profileEnv)) {
      if (value === null) {
        builder.setEnv(key, null);
      } else {
        builder.setRelativeProfileEnv(key, value);
      }
    }

    // 5. Apply caller-supplied session env overrides last.
    if (ctx.options.env) {
      for (const [key, value] of Object.entries(ctx.options.env)) {
        builder.setEnv(key, value);
      }
    }
  }
};

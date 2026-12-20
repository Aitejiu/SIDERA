import fs from 'node:fs';
import path from 'node:path';
import {
  RuntimeMountError,
  type MountCanvas,
  type MountContext,
  type MountModule
} from '../contracts/index.js';

function resolveHostSource(hostHome: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new RuntimeMountError(`Invalid relative credential path: "${relPath}"`);
  }
  const base = path.resolve(hostHome);
  const abs = path.resolve(base, relPath);
  if (abs !== base && !abs.startsWith(`${base}${path.sep}`)) {
    throw new RuntimeMountError(`Credential path escapes host home: "${relPath}"`);
  }
  return abs;
}

export const authMountModule: MountModule = {
  name: 'auth-mount',
  order: 20,
  apply(ctx: MountContext, builder: MountCanvas): void {
    const auth = ctx.options.auth ?? { mode: 'native' };

    if (auth.mode === 'env') {
      // Pure session-scoped API credentials: never symlink host OAuth state or persist to config files.
      for (const [key, value] of Object.entries(auth.credentials)) {
        builder.setEnv(key, value);
        builder.addSecretForRedaction(value);
      }
      return;
    }

    // Native mode: symlink host auth files (never copy, so OAuth refreshes persist back to host)
    // and seed sanitized base configuration stripped of ambient MCP/plugin/skill entries.
    for (const link of ctx.harness.credentialLinks ?? []) {
      const sourceAbs = resolveHostSource(ctx.hostHome, link.sourceRelPath);
      if (!fs.existsSync(sourceAbs)) {
        if (link.optional === false) {
          throw new RuntimeMountError(
            `Required credential path missing under host home: "${link.sourceRelPath}"`
          );
        }
        continue;
      }
      builder.ensureSymlink(sourceAbs, link.targetRelPath, link.kind, {
        copyFileInOsSandbox: true
      });
    }

    for (const rule of ctx.harness.configSanitization ?? []) {
      builder.seedSanitizedConfig(rule);
    }
  }
};

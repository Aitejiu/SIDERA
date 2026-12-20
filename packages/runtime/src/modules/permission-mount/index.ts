import fs from 'node:fs';
import path from 'node:path';
import {
  RuntimeMountError,
  RuntimeUnsupportedOptionError,
  type MountCanvas,
  type MountContext,
  type MountModule
} from '../../contracts/index.js';
import { osSandboxAdapter } from './os-sandbox-adapter.js';

function isSameOrWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveHostBinary(
  ctx: MountContext,
  sideraBinDir: string
): string | undefined {
  const overrideKey = ctx.harness.binaryOverrideEnv;
  if (overrideKey) {
    const configured = ctx.hostEnv[overrideKey];
    if (configured && configured.trim().length > 0) {
      const resolved = path.resolve(configured);
      if (!isSameOrWithin(resolved, sideraBinDir) && isExecutableFile(resolved)) {
        return resolved;
      }
    }
  }

  const pathValue = ctx.hostEnv.PATH ?? process.env.PATH ?? '';
  for (const binaryName of ctx.harness.binaryNames) {
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      const resolvedDir = path.resolve(dir);
      if (
        isSameOrWithin(resolvedDir, sideraBinDir) ||
        path.basename(resolvedDir) === '.sidera-bin'
      ) {
        continue;
      }
      const candidate = path.join(resolvedDir, binaryName);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function applyOsSandbox(
  ctx: MountContext,
  builder: MountCanvas,
  writablePaths: readonly string[]
): Promise<void> {
  const binaryName = ctx.harness.binaryNames[0] ?? ctx.harness.id;
  if (
    !binaryName ||
    binaryName === '.' ||
    binaryName === '..' ||
    binaryName.includes('/') ||
    binaryName.includes('\\') ||
    binaryName.includes('\0')
  ) {
    throw new RuntimeMountError(`Invalid runtime binary name for sandbox wrapper: "${binaryName}"`);
  }

  const sideraBinDir = path.join(ctx.profileDir, '.sidera-bin');
  fs.mkdirSync(sideraBinDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sideraBinDir, 0o700);

  const realBinary = resolveHostBinary(ctx, sideraBinDir);
  const execCommand = realBinary
    ? `exec ${shellSingleQuote(realBinary)} "$@"`
    : `echo ${shellSingleQuote(`sidera-runtime: binary "${binaryName}" was not found on host PATH`)} >&2; exit 127`;

  const wrapped = await osSandboxAdapter.wrapCommand({
    command: execCommand,
    cwd: ctx.options.cwd,
    profileDir: ctx.profileDir,
    additionalDirectories: ctx.options.additionalDirectories ?? [],
    writablePaths
  });

  const wrapperPath = path.join(sideraBinDir, binaryName);
  const wrapperSource = `#!/bin/sh\nexec ${wrapped} sidera-sandbox "$@"\n`;
  fs.writeFileSync(wrapperPath, wrapperSource, { encoding: 'utf8', mode: 0o700 });
  fs.chmodSync(wrapperPath, 0o700);

  if (ctx.harness.binaryOverrideEnv) {
    builder.setEnv(ctx.harness.binaryOverrideEnv, wrapperPath);
  }
  builder.prependPath(sideraBinDir);
  builder.setEffectivePermissions('read-only', 'os-sandbox');

  builder.addDisposer(() => {
    try {
      fs.unlinkSync(wrapperPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    osSandboxAdapter.cleanup();
  });
}

export const permissionMountModule: MountModule = {
  name: 'permission-mount',
  order: 60,
  async apply(ctx: MountContext, builder: MountCanvas): Promise<void> {
    const input = ctx.options.permissions;
    const mode = input?.mode ?? 'full-access';
    const dialect = ctx.harness.permissions;

    const disallowedTools = input?.disallowedTools ?? [];
    if (disallowedTools.length > 0) {
      if (dialect?.supportsDisallowedTools === false) {
        throw new RuntimeUnsupportedOptionError(
          'disallowedTools',
          ctx.options.runtimeId,
          `Runtime "${ctx.options.runtimeId}" does not support disallowedTools`
        );
      }
      for (const tool of disallowedTools) {
        builder.addDisallowedTool(tool);
      }
    }

    if (mode === 'inherit') {
      builder.setEffectivePermissions('inherit', 'inherit');
      return;
    }
    if (mode === 'full-access') {
      builder.setEffectivePermissions('full-access', 'bypass');
      return;
    }

    if (
      dialect?.supportsNativeReadOnly === true &&
      dialect.applyNativeReadOnly?.(ctx, builder) === true
    ) {
      builder.setEffectivePermissions('read-only', 'native');
      return;
    }

    if (dialect?.supportsSandboxReadOnlyFallback === false) {
      throw new RuntimeUnsupportedOptionError(
        'permissions.mode',
        ctx.options.runtimeId,
        `Runtime "${ctx.options.runtimeId}" cannot enforce read-only permissions`
      );
    }

    await applyOsSandbox(ctx, builder, input?.writablePaths ?? []);
  }
};

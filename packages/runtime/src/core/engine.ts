import os from 'node:os';
import path from 'node:path';
import {
  RuntimeError,
  RuntimeMountError,
  RuntimeNotFoundError,
  RuntimeUnsupportedOptionError,
  type HarnessDialect,
  type MountContext,
  type MountModule,
  type RuntimeAccountUsage,
  type RuntimeAuthStatus,
  type RuntimeDescriptor,
  type RuntimeEngine,
  type RuntimeId,
  type RuntimeModelEntry,
  type RuntimeProbeResult,
  type RuntimeSession,
  type RuntimeStaticCapabilities,
  type RuntimeUpdateInfo,
  type RuntimeUpgradeOptions,
  type RuntimeUpgradeResult,
  type SessionMountOptions
} from '../contracts/index.js';
import type { RuntimeDriverPort } from '../drivers/driver-port.js';
import { buildEffectivePath, buildSanitizedHostEnvOverlay } from './host-env.js';
import { MountBuilder } from './mount-builder.js';
import { createRedactor } from './redaction.js';
import { createSessionHandle } from './session-handle.js';

export interface CreateRuntimeEngineOptions {
  readonly driver: RuntimeDriverPort;
  readonly harnesses: readonly HarnessDialect[];
  readonly modules: readonly MountModule[];
  readonly hostHome?: string;
  readonly hostEnv?: NodeJS.ProcessEnv;
}

function buildProbeEnvOverlay(
  hostEnv: NodeJS.ProcessEnv,
  hostHome: string,
  hasCustomHostHome: boolean,
  hasCustomHostEnv: boolean
): Record<string, string | null> {
  const overlay: Record<string, string | null> = {};
  if (hasCustomHostEnv) {
    for (const [key, value] of Object.entries(hostEnv)) {
      if (value !== undefined) {
        overlay[key] = value;
      }
    }
  }
  const sanitized = buildSanitizedHostEnvOverlay(hostEnv);
  Object.assign(overlay, sanitized);
  if (hasCustomHostHome) {
    overlay.HOME = hostHome;
  }
  overlay.PATH = buildEffectivePath(hostEnv.PATH, [], process.execPath);
  return overlay;
}

function mergeDescriptor(
  harness: HarnessDialect,
  driver: RuntimeDriverPort
): RuntimeDescriptor {
  const meta = driver.getMetadata(harness.id);
  return {
    id: harness.id,
    brand: harness.brand ?? meta?.brand ?? { name: harness.id, icon: '' },
    binaryNames: harness.binaryNames,
    ...(harness.binaryOverrideEnv ? { binaryOverrideEnv: harness.binaryOverrideEnv } : {}),
    ...(harness.minVersion ?? meta?.minVersion
      ? { minVersion: harness.minVersion ?? meta?.minVersion }
      : {}),
    ...(meta?.suggestedMinVersion ? { suggestedMinVersion: meta.suggestedMinVersion } : {}),
    ...(harness.verifiedPlatforms ?? meta?.verifiedPlatforms
      ? { verifiedPlatforms: harness.verifiedPlatforms ?? meta?.verifiedPlatforms }
      : {}),
    supportsCrossCwdResume: harness.supportsCrossCwdResume,
    supportsHistoryInjection: harness.supportsHistoryInjection
  };
}

function mergeStaticCapabilities(
  harness: HarnessDialect,
  driverCaps: RuntimeStaticCapabilities
): RuntimeStaticCapabilities {
  return {
    ...driverCaps,
    historyInjection: driverCaps.historyInjection || harness.supportsHistoryInjection,
    supportsSystemPromptReplace: harness.instructions
      ? harness.instructions.supportsSystemPromptReplace
      : driverCaps.supportsSystemPromptReplace,
    supportsAppendSystemPrompt: harness.instructions
      ? harness.instructions.supportsAppendSystemPrompt
      : driverCaps.supportsAppendSystemPrompt,
    supportsNativeReadOnly: harness.permissions
      ? harness.permissions.supportsNativeReadOnly
      : driverCaps.supportsNativeReadOnly,
    supportsSandboxReadOnlyFallback: harness.permissions
      ? harness.permissions.supportsSandboxReadOnlyFallback
      : driverCaps.supportsSandboxReadOnlyFallback
  };
}

function sortModules(modules: MountModule[]): MountModule[] {
  return modules
    .map((mod, idx) => ({ mod, idx }))
    .sort((a, b) => {
      const orderDiff = (a.mod.order ?? 100) - (b.mod.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.idx - b.idx;
    })
    .map((entry) => entry.mod);
}

export function createRuntimeEngine(options: CreateRuntimeEngineOptions): RuntimeEngine {
  const { driver } = options;
  const hasCustomHostHome = options.hostHome !== undefined;
  const hasCustomHostEnv = options.hostEnv !== undefined;
  const hostHome = options.hostHome ?? os.homedir();
  const hostEnv: NodeJS.ProcessEnv = hasCustomHostHome
    ? { ...(options.hostEnv ?? process.env), HOME: hostHome }
    : (options.hostEnv ?? process.env);

  const harnesses = new Map<RuntimeId, HarnessDialect>();
  for (const harness of options.harnesses) {
    harnesses.set(harness.id, harness);
  }

  const binaryOverrides = new Map<RuntimeId, string>();

  const probeEnv = (): Record<string, string | null> => {
    const overlay = buildProbeEnvOverlay(hostEnv, hostHome, hasCustomHostHome, hasCustomHostEnv);
    for (const [ovId, ovPath] of binaryOverrides.entries()) {
      const overrideEnv = harnesses.get(ovId)?.binaryOverrideEnv;
      if (overrideEnv) {
        overlay[overrideEnv] = ovPath;
      }
    }
    return overlay;
  };

  let modules = sortModules([...options.modules]);

  const requireHarness = (runtimeId: RuntimeId): HarnessDialect => {
    const harness = harnesses.get(runtimeId);
    if (!harness) {
      throw new RuntimeNotFoundError(runtimeId);
    }
    return harness;
  };

  return {
    listDescriptors(): readonly RuntimeDescriptor[] {
      return [...harnesses.values()].map((h) => mergeDescriptor(h, driver));
    },

    getDescriptor(runtimeId: RuntimeId): RuntimeDescriptor | undefined {
      const harness = harnesses.get(runtimeId);
      return harness ? mergeDescriptor(harness, driver) : undefined;
    },

    async probe(runtimeId: RuntimeId): Promise<RuntimeProbeResult> {
      const harness = requireHarness(runtimeId);
      const result = await driver.probe(runtimeId, { env: probeEnv() });
      if (result.installed && result.capabilities) {
        return {
          ...result,
          capabilities: mergeStaticCapabilities(harness, result.capabilities)
        };
      }
      return result;
    },

    async probeAll(): Promise<readonly RuntimeProbeResult[]> {
      const ids = [...harnesses.keys()];
      return Promise.all(ids.map((id) => this.probe(id)));
    },

    async authStatus(runtimeId: RuntimeId): Promise<RuntimeAuthStatus> {
      requireHarness(runtimeId);
      return driver.authStatus(runtimeId, { env: probeEnv() });
    },

    async listModels(runtimeId: RuntimeId): Promise<readonly RuntimeModelEntry[]> {
      requireHarness(runtimeId);
      return driver.listModels(runtimeId, { env: probeEnv() });
    },

    async accountUsage(runtimeId: RuntimeId): Promise<RuntimeAccountUsage | null> {
      requireHarness(runtimeId);
      return driver.accountUsage(runtimeId, { env: probeEnv() });
    },

    async checkUpdate(runtimeId: RuntimeId): Promise<RuntimeUpdateInfo | null> {
      requireHarness(runtimeId);
      return driver.checkUpdate(runtimeId, { env: probeEnv() });
    },

    async upgrade(
      runtimeId: RuntimeId,
      upgradeOptions: RuntimeUpgradeOptions = {}
    ): Promise<RuntimeUpgradeResult> {
      requireHarness(runtimeId);
      if (typeof driver.upgrade !== 'function') {
        return { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
      }
      const env = {
        ...probeEnv(),
        ...(upgradeOptions.env ?? {})
      };
      const result = await driver.upgrade(runtimeId, {
        ...upgradeOptions,
        env
      });
      return result ?? { runtimeId, kind: 'unsupported', reason: 'upgrade_not_supported' };
    },

    async openSession(sessionOptions: SessionMountOptions): Promise<RuntimeSession> {
      const harness = requireHarness(sessionOptions.runtimeId);

      if (!sessionOptions.cwd || sessionOptions.cwd.includes('\0')) {
        throw new RuntimeMountError('Session "cwd" must be a non-empty path without NUL bytes');
      }
      if (!sessionOptions.profileRoot || sessionOptions.profileRoot.includes('\0')) {
        throw new RuntimeMountError(
          'Session "profileRoot" must be a non-empty path without NUL bytes'
        );
      }
      if (
        sessionOptions.instructions?.systemPrompt !== undefined &&
        harness.instructions?.supportsSystemPromptReplace === false
      ) {
        throw new RuntimeUnsupportedOptionError(
          'systemPrompt',
          sessionOptions.runtimeId,
          `Runtime "${sessionOptions.runtimeId}" does not support replacing systemPrompt`
        );
      }

      const redactor = createRedactor();
      if (sessionOptions.auth?.mode === 'env') {
        for (const value of Object.values(sessionOptions.auth.credentials)) {
          redactor.addSecret(value);
        }
      }

      const overrideBin = binaryOverrides.get(sessionOptions.runtimeId);
      const hasExplicitSessionBinOverride = Boolean(
        harness.binaryOverrideEnv &&
          sessionOptions.env &&
          Object.hasOwn(sessionOptions.env, harness.binaryOverrideEnv)
      );
      const sessionHostEnv: NodeJS.ProcessEnv =
        overrideBin !== undefined && harness.binaryOverrideEnv && !hasExplicitSessionBinOverride
          ? { ...hostEnv, [harness.binaryOverrideEnv]: overrideBin }
          : hostEnv;

      const builder = new MountBuilder({
        profileRoot: sessionOptions.profileRoot,
        runtimeId: sessionOptions.runtimeId,
        hostHome,
        hostEnv: sessionHostEnv,
        redactor,
        requestedPermissionMode: sessionOptions.permissions?.mode
      });

      const ctx: MountContext = {
        options: sessionOptions,
        harness,
        profileDir: builder.profileDir,
        hostHome,
        hostEnv: sessionHostEnv,
        isResume: sessionOptions.resume !== undefined,
        isFork: sessionOptions.fork !== undefined
      };

      try {
        if (
          overrideBin !== undefined &&
          harness.binaryOverrideEnv &&
          !hasExplicitSessionBinOverride
        ) {
          builder.setEnv(harness.binaryOverrideEnv, overrideBin);
        }
        for (const mod of modules) {
          await mod.apply(ctx, builder);
        }

        const committed = builder.commit();
        const mcpServers =
          committed.mcpServers.length > 0
            ? committed.mcpServers
            : (sessionOptions.mcp?.servers ?? []);
        const disallowedTools =
          committed.disallowedTools.length > 0
            ? committed.disallowedTools
            : (sessionOptions.permissions?.disallowedTools ?? []);

        const driverSession = await driver.openSession({
          options: sessionOptions,
          profileDir: committed.profileDir,
          env: committed.env,
          launchArgs: committed.launchArgs,
          mcpServers,
          disallowedTools,
          effectivePermissions: committed.effectivePermissions,
          ...(committed.nativeMemoryDefault !== undefined
            ? { nativeMemoryDefault: committed.nativeMemoryDefault }
            : {}),
          resolvedInstructions: committed.resolvedInstructions,
          redact: redactor.redact
        });

        return createSessionHandle({
          driverSession,
          profileDir: committed.profileDir,
          effectivePermissions: committed.effectivePermissions,
          redactor,
          retainedBytes: sessionOptions.retainedBytes,
          onDispose: () => builder.dispose()
        });
      } catch (err) {
        try {
          await builder.dispose();
        } catch {
          // Preserve the primary open error while still running cleanup disposers.
        }
        if (err instanceof RuntimeError) {
          throw err;
        }
        const message = err instanceof Error ? redactor.redact(err.message) : redactor.redact(String(err));
        throw new RuntimeError('open_session_failed', message, { cause: err });
      }
    },

    registerHarness(harness: HarnessDialect): void {
      harnesses.set(harness.id, harness);
    },

    registerModule(module: MountModule): void {
      const filtered = modules.filter((m) => m.name !== module.name);
      filtered.push(module);
      modules = sortModules(filtered);
    },

    setBinaryOverride(runtimeId: RuntimeId, binaryPath: string | null): void {
      requireHarness(runtimeId);
      if (binaryPath === null || binaryPath.trim().length === 0) {
        binaryOverrides.delete(runtimeId);
        return;
      }
      if (binaryPath.includes('\0')) {
        throw new RuntimeMountError('Binary override path must not contain NUL bytes');
      }
      const resolved = path.resolve(binaryPath.trim());
      binaryOverrides.set(runtimeId, resolved);
    },

    getBinaryOverrides(): Readonly<Record<string, string>> {
      return { ...Object.fromEntries(binaryOverrides.entries()) };
    }
  };
}

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  RuntimeMountError,
  type ConfigFormat,
  type ConfigSanitizationRule,
  type MountCanvas,
  type PermissionMode,
  type ResolvedInstructions,
  type RuntimeMcpServerConfig,
  type SessionEffectivePermissions
} from '../contracts/index.js';
import { parseConfigObject, stringifyConfigObject } from './codecs.js';
import { buildEffectivePath } from './host-env.js';
import type { Redactor } from './redaction.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deepClone(v);
    }
    return out as T;
  }
  return value;
}

export function deepMergeRecords(
  base: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const result = deepClone(base) as Record<string, unknown>;
  for (const [key, patchValue] of Object.entries(patch)) {
    if (patchValue === undefined) continue;
    const baseValue = result[key];
    if (isPlainObject(baseValue) && isPlainObject(patchValue)) {
      result[key] = deepMergeRecords(baseValue, patchValue);
    } else {
      result[key] = deepClone(patchValue);
    }
  }
  return result;
}

function resolveInside(baseDir: string, relPath: string): string {
  if (!relPath || relPath.includes('\0') || path.isAbsolute(relPath)) {
    throw new RuntimeMountError(`Invalid relative mount path: "${relPath}"`);
  }
  const baseResolved = path.resolve(baseDir);
  const target = path.resolve(baseResolved, relPath);
  if (target !== baseResolved && !target.startsWith(`${baseResolved}${path.sep}`)) {
    throw new RuntimeMountError(`Mount path escapes root directory: "${relPath}"`);
  }
  return target;
}

function deleteNestedPath(obj: Record<string, unknown>, segments: readonly string[]): void {
  if (segments.length === 0) return;
  const [head, ...rest] = segments;
  if (!head || !(head in obj)) return;
  if (rest.length === 0) {
    delete obj[head];
    return;
  }
  const child = obj[head];
  if (isPlainObject(child)) {
    deleteNestedPath(child, rest);
  }
}

function sanitizeRecord(
  raw: Record<string, unknown>,
  spec: ConfigSanitizationRule
): Record<string, unknown> {
  let out: Record<string, unknown>;
  if (spec.pickKeys) {
    out = {};
    for (const key of spec.pickKeys) {
      if (Object.hasOwn(raw, key)) {
        out[key] = deepClone(raw[key]);
      }
    }
  } else {
    out = deepClone(raw);
  }

  if (spec.omitKeys) {
    for (const key of spec.omitKeys) {
      delete out[key];
    }
  }

  if (spec.omitNestedKeys) {
    for (const segments of spec.omitNestedKeys) {
      deleteNestedPath(out, segments);
    }
  }

  return out;
}

function inferFormat(filePath: string, fallback: ConfigFormat): ConfigFormat {
  if (filePath.endsWith('.jsonc')) return 'jsonc';
  if (filePath.endsWith('.toml')) return 'toml';
  if (filePath.endsWith('.json')) return 'json';
  return fallback;
}

function lstatSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function statSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.statSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function atomicWriteFile0600(absPath: string, content: string): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${absPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure if tmp wasn't created
    }
    throw err;
  }
}

export interface CommittedMount {
  readonly profileDir: string;
  readonly env: Readonly<Record<string, string | null>>;
  readonly launchArgs: readonly string[];
  readonly mcpServers: readonly RuntimeMcpServerConfig[];
  readonly disallowedTools: readonly string[];
  readonly effectivePermissions: SessionEffectivePermissions;
  readonly nativeMemoryDefault?: 'off';
  readonly resolvedInstructions: ResolvedInstructions;
}

interface PendingSymlink {
  readonly targetAbsPath: string;
  readonly linkRelPath: string;
  readonly kind?: 'file' | 'dir';
  readonly copyFileInOsSandbox?: boolean;
}

interface ConfigBuffer {
  readonly format: 'json' | 'toml';
  data: Record<string, unknown>;
  embeddedEnvKey?: string;
}

export class MountBuilder implements MountCanvas {
  readonly profileDir: string;
  readonly hostHome: string;
  readonly hostEnv: NodeJS.ProcessEnv;

  private readonly redactor: Redactor;
  private readonly dirs = new Map<string, number>();
  private readonly symlinks = new Map<string, PendingSymlink>();
  private readonly configBuffers = new Map<string, ConfigBuffer>();
  private readonly envJsonBuffers = new Map<string, Record<string, unknown>>();
  private readonly envOverlay = new Map<string, string | null>();
  private readonly pathPrepends: string[] = [];
  private readonly launchArgsList: string[] = [];
  private readonly mcpServersList: RuntimeMcpServerConfig[] = [];
  private readonly disallowedToolsSet = new Set<string>();
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private effectivePermissions: SessionEffectivePermissions = {
    requestedMode: 'full-access',
    mechanism: 'bypass'
  };
  private nativeMemoryDefault?: 'off';
  private resolvedInstructions: ResolvedInstructions = {};
  private readonly explicitEnvKeys = new Set<string>();
  private disposed = false;

  constructor(params: {
    readonly profileRoot: string;
    readonly runtimeId: string;
    readonly hostHome: string;
    readonly hostEnv: NodeJS.ProcessEnv;
    readonly redactor: Redactor;
    readonly requestedPermissionMode?: PermissionMode;
  }) {
    if (
      !params.runtimeId ||
      params.runtimeId.includes('\0') ||
      params.runtimeId.includes('/') ||
      params.runtimeId.includes('\\') ||
      params.runtimeId === '.' ||
      params.runtimeId === '..'
    ) {
      throw new RuntimeMountError(`Invalid runtimeId for profile path: "${params.runtimeId}"`);
    }
    this.profileDir = path.resolve(params.profileRoot, params.runtimeId);
    this.hostHome = path.resolve(params.hostHome);
    this.hostEnv = params.hostEnv;
    this.redactor = params.redactor;
    const requestedMode = params.requestedPermissionMode ?? 'full-access';
    this.effectivePermissions = {
      requestedMode,
      mechanism: requestedMode === 'inherit' ? 'inherit' : 'bypass'
    };
  }

  resolveProfilePath(relPath: string): string {
    return resolveInside(this.profileDir, relPath);
  }

  ensureDir(relPath: string, mode = 0o700): string {
    const absPath = resolveInside(this.profileDir, relPath);
    this.dirs.set(absPath, mode);
    return absPath;
  }

  ensureSymlink(
    targetAbsPath: string,
    linkRelPath: string,
    kind?: 'file' | 'dir',
    options?: { readonly copyFileInOsSandbox?: boolean }
  ): void {
    if (!targetAbsPath || targetAbsPath.includes('\0') || !path.isAbsolute(targetAbsPath)) {
      throw new RuntimeMountError(`Symlink target must be an absolute path: "${targetAbsPath}"`);
    }
    // Validate containment upfront
    resolveInside(this.profileDir, linkRelPath);
    this.symlinks.set(linkRelPath, {
      targetAbsPath,
      linkRelPath,
      kind,
      ...(options?.copyFileInOsSandbox === true ? { copyFileInOsSandbox: true } : {})
    });
  }

  seedSanitizedConfig(spec: ConfigSanitizationRule): boolean {
    const candidates = [spec.sourceRelPath, ...(spec.fallbackSourceRelPaths ?? [])];
    let selectedPath: string | null = null;
    let rawContent: string | null = null;

    for (const candidateRel of candidates) {
      const candidateAbs = resolveInside(this.hostHome, candidateRel);
      try {
        rawContent = fs.readFileSync(candidateAbs, 'utf8');
        selectedPath = candidateAbs;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw err;
      }
    }

    if (selectedPath === null || rawContent === null) {
      if (spec.optional === false) {
        throw new RuntimeMountError(
          `Required config file not found under host home: "${spec.sourceRelPath}"`
        );
      }
      return false;
    }

    const inputFormat = inferFormat(selectedPath, spec.format);
    const parsed = parseConfigObject(rawContent, inputFormat);
    const sanitized = sanitizeRecord(parsed, spec);
    const targetFormat: 'json' | 'toml' = spec.format === 'toml' ? 'toml' : 'json';

    const existing = this.configBuffers.get(spec.targetRelPath);
    if (existing) {
      // Seed sits beneath any module patches already buffered for the same file
      existing.data = deepMergeRecords(sanitized, existing.data);
      if (spec.embeddedEnvKey !== undefined) {
        existing.embeddedEnvKey = spec.embeddedEnvKey;
      }
    } else {
      resolveInside(this.profileDir, spec.targetRelPath);
      this.configBuffers.set(spec.targetRelPath, {
        format: targetFormat,
        data: sanitized,
        ...(spec.embeddedEnvKey !== undefined ? { embeddedEnvKey: spec.embeddedEnvKey } : {})
      });
    }
    return true;
  }

  mergeJson(relPath: string, patch: Readonly<Record<string, unknown>>): void {
    resolveInside(this.profileDir, relPath);
    const existing = this.configBuffers.get(relPath);
    if (existing) {
      if (existing.format !== 'json') {
        throw new RuntimeMountError(`Format mismatch merging JSON into ${existing.format}: "${relPath}"`);
      }
      existing.data = deepMergeRecords(existing.data, patch);
    } else {
      this.configBuffers.set(relPath, { format: 'json', data: deepMergeRecords({}, patch) });
    }
  }

  mergeToml(relPath: string, patch: Readonly<Record<string, unknown>>): void {
    resolveInside(this.profileDir, relPath);
    const existing = this.configBuffers.get(relPath);
    if (existing) {
      if (existing.format !== 'toml') {
        throw new RuntimeMountError(`Format mismatch merging TOML into ${existing.format}: "${relPath}"`);
      }
      existing.data = deepMergeRecords(existing.data, patch);
    } else {
      this.configBuffers.set(relPath, { format: 'toml', data: deepMergeRecords({}, patch) });
    }
  }

  mergeEnvJson(envKey: string, patch: Readonly<Record<string, unknown>>): void {
    const existing = this.envJsonBuffers.get(envKey) ?? {};
    this.envJsonBuffers.set(envKey, deepMergeRecords(existing, patch));
  }

  setEnv(key: string, value: string | null): void {
    this.explicitEnvKeys.add(key);
    this.envOverlay.set(key, value);
  }

  seedHostEnv(key: string, value: string | null): void {
    this.envOverlay.set(key, value);
  }

  setRelativeProfileEnv(key: string, relPath: string): void {
    this.explicitEnvKeys.add(key);
    const absPath = relPath === '.' ? this.profileDir : resolveInside(this.profileDir, relPath);
    this.envOverlay.set(key, absPath);
  }

  prependPath(dir: string): void {
    if (dir && !dir.includes('\0')) {
      this.pathPrepends.push(dir);
    }
  }

  addLaunchArgs(...args: readonly string[]): void {
    this.launchArgsList.push(...args);
  }

  addMcpServer(server: RuntimeMcpServerConfig): void {
    this.mcpServersList.push(server);
  }

  addDisallowedTool(toolName: string): void {
    this.disallowedToolsSet.add(toolName);
  }

  addSecretForRedaction(secret: string): void {
    this.redactor.addSecret(secret);
  }

  addDisposer(fn: () => void | Promise<void>): void {
    this.disposers.push(fn);
  }

  setEffectivePermissions(
    requestedMode: PermissionMode,
    mechanism: SessionEffectivePermissions['mechanism']
  ): void {
    this.effectivePermissions = { requestedMode, mechanism };
  }

  setNativeMemoryDefault(value: 'off'): void {
    this.nativeMemoryDefault = value;
  }

  setResolvedInstructions(instructions: ResolvedInstructions): void {
    this.resolvedInstructions = {
      ...(instructions.systemPrompt !== undefined ? { systemPrompt: instructions.systemPrompt } : {}),
      ...(instructions.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: instructions.appendSystemPrompt }
        : {})
    };
  }

  commit(): CommittedMount {
    // 1. Create profile root and persistent directories
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    for (const [absDir, mode] of this.dirs.entries()) {
      fs.mkdirSync(absDir, { recursive: true, mode });
    }

    // 2. Create/refresh symlinks safely (lstat + unlink, never recursive rm)
    for (const entry of this.symlinks.values()) {
      const linkAbsPath = resolveInside(this.profileDir, entry.linkRelPath);
      fs.mkdirSync(path.dirname(linkAbsPath), { recursive: true, mode: 0o700 });

      const existingStat = lstatSafe(linkAbsPath);
      const targetStat = statSafe(entry.targetAbsPath);
      const materializeIsolatedCopy =
        this.effectivePermissions.mechanism === 'os-sandbox' &&
        entry.copyFileInOsSandbox === true &&
        targetStat?.isFile() === true;

      if (materializeIsolatedCopy) {
        if (existingStat?.isDirectory()) {
          throw new RuntimeMountError(
            `Refusing to replace real directory with isolated credential file at "${linkAbsPath}"`
          );
        }
        const tmpPath = `${linkAbsPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          fs.copyFileSync(entry.targetAbsPath, tmpPath);
          fs.chmodSync(tmpPath, 0o600);
          fs.renameSync(tmpPath, linkAbsPath);
        } catch (err) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // Ignore temp cleanup failure when the copy never created the file.
          }
          throw err;
        }
        continue;
      }

      if (existingStat !== null) {
        if (existingStat.isSymbolicLink()) {
          if (fs.readlinkSync(linkAbsPath) === entry.targetAbsPath) {
            continue;
          }
          fs.unlinkSync(linkAbsPath);
        } else if (existingStat.isDirectory()) {
          throw new RuntimeMountError(
            `Refusing to replace real directory with symlink at "${linkAbsPath}"`
          );
        } else {
          fs.unlinkSync(linkAbsPath);
        }
      }

      const linkType: 'dir' | 'file' = entry.kind ?? (targetStat?.isDirectory() ? 'dir' : 'file');
      fs.symlinkSync(entry.targetAbsPath, linkAbsPath, linkType);
    }

    // 3. Atomically write merged config files with 0600 mode
    for (const [relPath, buf] of this.configBuffers.entries()) {
      const absPath = resolveInside(this.profileDir, relPath);
      let data = buf.data;
      if (buf.embeddedEnvKey !== undefined && this.explicitEnvKeys.size > 0) {
        const embedded = data[buf.embeddedEnvKey];
        if (isPlainObject(embedded)) {
          const filtered: Record<string, unknown> = { ...embedded };
          let changed = false;
          for (const key of this.explicitEnvKeys) {
            if (Object.hasOwn(filtered, key)) {
              delete filtered[key];
              changed = true;
            }
          }
          if (changed) {
            data = { ...data, [buf.embeddedEnvKey]: filtered };
          }
        }
      }
      const serialized = stringifyConfigObject(data, buf.format);
      atomicWriteFile0600(absPath, serialized);
    }

    // 4. Finalize env overlay (including merged JSON env vars and effective PATH)
    const finalEnv: Record<string, string | null> = {};
    for (const [key, value] of this.envOverlay.entries()) {
      finalEnv[key] = value;
    }
    for (const [envKey, obj] of this.envJsonBuffers.entries()) {
      finalEnv[envKey] = JSON.stringify(obj);
    }

    const explicitPath = this.envOverlay.get('PATH');
    const basePath = explicitPath === null ? undefined : (explicitPath ?? this.hostEnv.PATH);
    finalEnv.PATH = buildEffectivePath(basePath, this.pathPrepends, process.execPath);

    return {
      profileDir: this.profileDir,
      env: finalEnv,
      launchArgs: [...this.launchArgsList],
      mcpServers: [...this.mcpServersList],
      disallowedTools: [...this.disallowedToolsSet],
      effectivePermissions: this.effectivePermissions,
      nativeMemoryDefault: this.nativeMemoryDefault,
      resolvedInstructions: { ...this.resolvedInstructions }
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    const errors: unknown[] = [];
    for (let i = this.disposers.length - 1; i >= 0; i -= 1) {
      const fn = this.disposers[i]!;
      try {
        await fn();
      } catch (err) {
        errors.push(err);
      }
    }
    this.disposers.length = 0;

    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Multiple errors while disposing mount resources');
    }
  }
}
